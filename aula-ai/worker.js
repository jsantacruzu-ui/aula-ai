
const SUPABASE_URL = "https://olkhplrgtcxrrnpmbjgd.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_0db7VfdBlXTrubYldbH_TQ_T0vrSbKV";

const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const AUDIO_MODEL = "@cf/openai/whisper-large-v3-turbo";

const MAX_IMAGES = 4;
const MAX_IMAGE_CHARS = 1200000;
const MAX_AUDIO_CHARS = 5600000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS"
    }
  });
}

function textFromContent(content) {
  if (typeof content === "string") return content;

  if (Array.isArray(content)) {
    return content
      .map(item => {
        if (typeof item === "string") return item;
        if (item && typeof item.text === "string") return item.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }

  return "";
}

function extractModelText(result) {
  if (typeof result === "string") return result.trim();

  if (!result || typeof result !== "object") {
    return "";
  }

  const candidates = [
    result.response,
    result.output_text,
    result.generated_text,
    result.text,
    result.message?.content,
    result.choices?.[0]?.message?.content,
    result.choices?.[0]?.text,
    result.content
  ];

  for (const candidate of candidates) {
    const value = textFromContent(candidate).trim();
    if (value) return value;
  }

  return "";
}

async function authenticate(request) {
  const auth = request.headers.get("Authorization") || "";

  if (!auth.startsWith("Bearer ")) {
    return {
      error: json({
        error: "Inicia sesión en Aula AI."
      }, 401)
    };
  }

  const response = await fetch(
    `${SUPABASE_URL}/auth/v1/user`,
    {
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: auth
      }
    }
  );

  if (!response.ok) {
    return {
      error: json({
        error: "Tu sesión no es válida. Vuelve a iniciar sesión."
      }, 401)
    };
  }

  return {
    auth,
    user: await response.json()
  };
}

async function runModel(env, messages, maxTokens = 3000) {
  if (!env.AI) {
    throw new Error(
      "La conexión Workers AI (AI) no está disponible."
    );
  }

  const result = await env.AI.run(MODEL, {
    messages,
    max_completion_tokens: maxTokens,
    temperature: 0.2,
    chat_template_kwargs: {
      enable_thinking: false
    }
  });

  const answer = extractModelText(result);

  if (!answer) {
    const fields =
      result && typeof result === "object"
        ? Object.keys(result).join(", ")
        : typeof result;

    throw new Error(
      `El modelo no devolvió texto reconocible. Campos: ${fields || "ninguno"}.`
    );
  }

  return answer;
}

// Validar las imágenes enviadas por Tampermonkey.
function validateImages(rawImages) {
  if (!Array.isArray(rawImages)) return [];

  // Una imagen incorrecta no debe cancelar todo el ejercicio.
  // Se descartan solo las entradas dañadas o con MIME no admitido.
  return rawImages.slice(0, MAX_IMAGES).flatMap((item, index) => {
    const dataUrl =
      typeof item === "string"
        ? item
        : item?.dataUrl;

    const description =
      typeof item === "object"
        ? String(item.description || `Imagen ${index + 1}`)
        : `Imagen ${index + 1}`;

    const valid =
      typeof dataUrl === "string" &&
      dataUrl.length <= MAX_IMAGE_CHARS &&
      /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(dataUrl);

    if (!valid) {
      console.warn(
        `Aula AI: se omitió la imagen ${index + 1} por formato o tamaño no válido.`
      );
      return [];
    }

    return [{
      dataUrl,
      description: description.slice(0, 160)
    }];
  });
}

// Transcribir el audio del reproductor.
async function transcribeAudio(env, audioBase64) {
  if (!env.AI) {
    throw new Error("Workers AI no está disponible.");
  }

  if (
    typeof audioBase64 !== "string" ||
    !audioBase64.trim()
  ) {
    throw new Error("No se recibió el audio para transcribir.");
  }

  let encoded = audioBase64.trim();

  if (encoded.startsWith("data:")) {
    const comma = encoded.indexOf(",");

    if (comma < 0) {
      throw new Error("El archivo de audio no tiene un formato válido.");
    }

    encoded = encoded.slice(comma + 1);
  }

  if (encoded.length > MAX_AUDIO_CHARS) {
    throw new Error(
      "El audio supera el tamaño permitido. Graba un fragmento más corto."
    );
  }

  if (!/^[A-Za-z0-9+/=]+$/.test(encoded)) {
    throw new Error("El audio no está codificado correctamente.");
  }

  const result = await env.AI.run(AUDIO_MODEL, {
    audio: encoded,
    task: "transcribe",
    vad_filter: true
  });

  const transcript = String(
    result?.text ||
    result?.transcription_info?.text ||
    result?.response ||
    ""
  ).trim();

  if (!transcript) {
    throw new Error("No se reconocieron palabras en el audio.");
  }

  return transcript;
}

async function recordUsage(auth, userId) {
  try {
    await fetch(
      `${SUPABASE_URL}/rest/v1/ai_usage`,
      {
        method: "POST",
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          Authorization: auth,
          "Content-Type": "application/json",
          Prefer: "return=minimal"
        },
        body: JSON.stringify({
          user_id: userId
        })
      }
    );
  } catch (error) {
    console.error(
      "No se pudo registrar el uso:",
      error?.message || error
    );
  }
}

// Actividades del panel principal.
async function handleStudy(body, env, session) {
  const title = String(body.title || "Consulta").slice(0, 160);
  const prompt = String(body.prompt || "").trim().slice(0, 12000);
  const subject = String(body.subject || "General").slice(0, 80);
  const mode = String(body.mode || "explain");

  if (!prompt) {
    return json({
      error: "Escribe una pregunta o ejercicio."
    }, 400);
  }

  const instructions = {
    explain:
      "Explica el tema paso a paso, desde los fundamentos y con ejemplos.",

    solve:
      "Resuelve el ejercicio paso a paso. Muestra procedimiento, operaciones y respuesta final.",

    review:
      "Revisa la respuesta del estudiante. Señala aciertos, errores y cómo corregirlos.",

    summarize:
      "Elabora un resumen organizado, fiel al contenido y con ideas principales.",

    practice:
      "Prepara una práctica breve con preguntas progresivas y respuestas explicadas al final."
  };

  const system =
    `Eres Aula AI, un tutor académico claro, paciente y riguroso. ` +
    `Responde en español salvo que pidan otro idioma. ` +
    `Materia: ${subject}. ` +
    `Objetivo: ${instructions[mode] || instructions.explain} ` +
    `Usa títulos y listas cuando ayuden. ` +
    `No inventes datos ni fuentes. Si falta información, dilo. ` +
    `En matemáticas y contabilidad muestra los cálculos y verifica el resultado.`;

  const answer = await runModel(
    env,
    [
      {
        role: "system",
        content: system
      },
      {
        role: "user",
        content: `Título: ${title}\n\nConsulta:\n${prompt}`
      }
    ],
    3000
  );

  await recordUsage(session.auth, session.user.id);

  return json({
    answer,
    model: MODEL
  });
}

// Resolver actividades que contienen texto, imágenes o audio.

function parseFirstJsonObject(raw) {
  const source = String(raw || "").replace(/^\uFEFF/, "");
  for (let start = 0; start < source.length; start++) {
    if (source[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < source.length; index++) {
      const char = source[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth++;
      else if (char === "}") {
        depth--;
        if (depth === 0) {
          const candidate = source.slice(start, index + 1);
          try { return JSON.parse(candidate); }
          catch {
            try { return JSON.parse(candidate.replace(/,\s*([}\]])/g, "$1")); }
            catch { break; }
          }
        }
      }
    }
  }
  throw new Error("La IA generó una respuesta estructurada, pero no se pudo interpretar como JSON. Se descartó el texto adicional para evitar ejecutar respuestas incompletas.");
}

async function handleSolve(body, env, session) {
  const pageText = String(
    body.pageText || ""
  ).slice(0, 14000);

  const controls = Array.isArray(body.controls)
    ? body.controls.slice(0, 100)
    : [];

  const title = String(
    body.title || "Actividad"
  ).slice(0, 200);

  const images = validateImages(body.images);

  // Detectar explícitamente rompecabezas de letras antes de construir el
  // prompt. Cambridge puede enviar las fichas como gap_match_drag con texto
  // de una letra, pero sin la marca letter_candidate del userscript antiguo.
  const letterOrderingInstruction =
    /put the letters? in (?:the )?(?:correct|right )?order|put the letters in (?:the )?(?:correct|right) order|order the letters|arrange the letters|letters in the correct order|letters in the right order|unscramble|ordena las letras|ordena las letras en el orden correcto/i.test(
      pageText + " " + title
    );
  const normalizeTileText = value =>
    String(value || "").normalize("NFKC").replace(/\\s+/g, " ").trim();
  if (letterOrderingInstruction) {
    for (const control of controls) {
      const className = String(control.className || "").toLowerCase();
      const isTile =
        control.cambridgeInteraction === "drag-source" ||
        /gap_match_drag|drag_element|letter/.test(className) ||
        String(control.type || "").toLowerCase() === "draggable";
      const visibleTileText = normalizeTileText(
        control.letter_text || control.label || control.value || ""
      );
      if (isTile) {
        control.letter_candidate = true;
        control.letter_text = visibleTileText.slice(0, 24);
      }
    }
  }

  let audioText = String(
    body.audioText || ""
  ).trim().slice(0, 12000);

  // No gastar la cuota Whisper en actividades visuales/de letras que no
  // requieren escuchar. Transcribir solo si la consigna pide escuchar,
  // oír o trabajar explícitamente con una grabación.
  const requiresAudioTranscription =
    /\b(listen|listening|hear|heard|recording|audio recording|escucha|escuchar|o[ií]r|grabaci[oó]n)\b/i.test(
      pageText + " " + title
    );
  if (
    body.audioBase64 &&
    requiresAudioTranscription &&
    !audioText
  ) {
    const transcript = await transcribeAudio(
      env,
      body.audioBase64
    );
    audioText = String(transcript || "").trim().slice(0, 12000);
  }

  // Un ejercicio explícitamente basado en listening no debe resolverse
  // a ciegas. Detener antes de llamar al modelo si no hay transcripción.
  const isListeningChoiceTask =
    /listen[\s\S]{0,120}choose\s+the\s+correct\s+answers?/i.test(pageText);

  if (isListeningChoiceTask && !audioText.trim()) {
    return json({
      actions: [],
      summary: "Se detectó una pregunta de listening, pero no se recibió una transcripción del audio.",
      stop_reason: "No se marcaron casillas para evitar adivinar. Comprueba que el audio se haya reproducido y capturado correctamente.",
      model: MODEL,
      precisionReview: "not-run",
      media: {
        images: images.length,
        audioTranscribed: false
      }
    });
  }

  if (
    !pageText.trim() &&
    !controls.length &&
    !images.length &&
    !audioText
  ) {
    return json({
      error: "No encontré texto, controles, imágenes ni audio que analizar."
    }, 400);
  }

  const prompt = `
Analiza una actividad educativa de una página web.

Puede contener:
- Texto normal.
- Imágenes de preguntas.
- Capturas de pantalla.
- Gráficos.
- Fotogramas de vídeo.
- Transcripciones de audio.

Lee cuidadosamente todo el material visual.

Si una pregunta aparece en una imagen, gráfico o fotograma, interprétala y resuélvela.

Si hay audio transcrito, úsalo como fuente de información y conserva el idioma de la actividad.

Devuelve SOLO JSON válido con esta estructura:

{
  "actions": [
    {
      "control_index": 0,
      "action": "fill|select|click|click_image|drag",
      "target_control_index": 0,
      "value": "respuesta exacta",
      "question": "pregunta breve",
      "explanation": "razón breve",
      "confidence": 0.0,
      "gap_order": 1,
      "letter_order": 1
    }
  ],
  "summary": "resumen breve",
  "stop_reason": ""
}

Reglas:
- Resuelve los ejercicios visibles con la información disponible.
- Para campos de texto usa fill.
- Identifica los campos que se pueden escribir por type "text", "search", "email", "number", "tel", "url", "textarea", "textbox" o "contenteditable". No confundas un campo de texto con un botón o una zona de arrastre.
- El control de destino debe ser exactamente el control_index de la caja de escritura; consulta label, placeholder, nearby_text y type para emparejarlo con la oración correspondiente.
- Si el control tiene nearby_text, úsalo para comprobar que esa caja pertenece a la oración que estás resolviendo. En actividades de imagen + oración, devuelve fill sobre el campo de esa oración, no sobre la imagen ni sobre un contenedor decorativo.
- Si hay un solo campo de escritura visible y una sola oración incompleta, utiliza ese campo para la respuesta. No dejes actions vacío solamente porque el campo no tenga placeholder o label.
- NUEVO TIPO: actividad con hasta TRES respuestas por escrito en una misma pregunta.
  - Detecta los campos editables que pertenezcan a la actividad y comprueba sus metadatos text_field_order y text_field_count.
  - Si hay dos o tres campos, devuelve una acción "fill" independiente para CADA campo que pueda resolverse. El campo con text_field_order 1 corresponde al primer apartado/casilla en orden de lectura, el 2 al segundo y el 3 al tercero, salvo que label, placeholder o nearby_text indiquen claramente otra asociación.
  - Antes de generar las acciones, crea mentalmente una tabla de correspondencia: text_field_order, nearby_text/label, pregunta exacta, respuesta. Resuelve cada pregunta por separado; no reutilices la respuesta de otra casilla.
  - Cuando varios campos compartan el mismo nearby_text porque Cambridge los coloca en un único contenedor, utiliza text_field_order y el texto de la página para distinguirlos. No envíes las tres respuestas al primer campo.
  - Devuelve exactamente un fill por cada campo respondible, con índices distintos y ordenados por text_field_order. Si una casilla ya contiene una respuesta correcta, no la sobrescribas. Si no puedes resolver una, explica cuál y por qué; no omitas silenciosamente las otras.
  - Comprueba cada respuesta contra su pregunta concreta. No repitas la misma respuesta en varios campos, no dupliques control_index y no escribas explicaciones dentro de las casillas.
  - Si hay tres espacios, intenta completar los tres, pero solamente cuando cada respuesta esté sustentada por la consigna, el contexto, el audio o las imágenes. Si un apartado no puede resolverse, deja solo ese espacio vacío y explica qué información falta.
  - Si el enunciado pide tres ejemplos pero solo hay UN campo, escribe hasta tres respuestas breves separadas claramente únicamente cuando la consigna admita varias respuestas en el mismo campo.
  - Si hay audio, imagen o vídeo, usa ese material junto con el texto para resolver cada apartado. No inventes información que no se escucha ni aparece.
  - No confundas cuadros de respuesta con campos de búsqueda, inicio de sesión, navegación o controles decorativos. Usa solamente los control_index de campos editables de la actividad.
  - Devuelve hasta tres acciones fill, una por cada casilla, en orden y sin repetir índices.
- NUEVO TIPO DE ACTIVIDAD: imagen + oración con espacio para escribir.
  - Analiza conjuntamente la imagen real enviada y el texto de la oración; no resuelvas usando solo una de las dos fuentes.
  - Lee la oración completa antes y después del espacio vacío para identificar qué tipo de palabra falta (sustantivo, verbo, adjetivo, número, etc.).
  - Observa la imagen para reconocer el objeto, persona, animal, acción, lugar o concepto que representa.
  - Usa la imagen como pista semántica y la gramática/contexto de la oración para determinar la palabra exacta que completa la frase.
  - Si la actividad muestra varias imágenes, identifica cuál corresponde a la oración que contiene el campo de texto; no confundas imágenes decorativas con respuestas.
  - Cuando la respuesta sea una palabra o frase que debe escribirse, devuelve action "fill" con el control_index del input o textarea visible correspondiente y value con la respuesta exacta, respetando el idioma de la actividad.
  - No devuelvas click_image para este tipo de ejercicio si la respuesta solicitada debe escribirse en un campo de texto.
  - No escribas explicaciones dentro del campo: solo la respuesta.
  - Si hay varias casillas de texto, relaciona cada una con su oración cercana y devuelve una acción fill para cada respuesta inequívoca.
  - Si la imagen o la oración no se capturó/leyó con suficiente claridad, no adivines; indica qué pista falta en stop_reason.
- NUEVO TIPO: completar conversaciones o diálogos mediante VARIOS menús desplegables.
  - Prioriza todos los controles type "select" detectados: cada uno representa un hueco independiente, aunque compartan el mismo párrafo.
  - Usa select_order/select_count y nearby_text para asociar cada menú con su posición en el diálogo. Si nearby_text se repite, usa el orden visual y la frase completa.
  - Antes de responder, comprueba que cada value exista exactamente en options del mismo control. Devuelve una acción select por cada hueco resoluble.
  - Lee todas las intervenciones de la conversación y conserva el contexto entre las frases (por ejemplo, una pregunta sobre el verano y la respuesta "It'll be busy").
  - Cada control type "select" es un desplegable HTML nativo independiente. Revisa su lista options y elige la opción exacta más adecuada para ESE espacio.
  - Devuelve una acción "select" por CADA desplegable que puedas resolver, no solo para el primero. No dejes sin responder los demás espacios de la misma conversación.
  - Usa gramática y significado conjuntamente: tiempo verbal, concordancia, estructura de la pregunta y respuesta de la otra persona. No elijas una opción solo porque aparece primero.
  - Si un control type "select" no contiene options, no inventes la respuesta: indica en stop_reason que faltan las opciones de ese menú.
  - No confundas el menú de opciones abierto con otro espacio; cada acción debe apuntar al control_index del desplegable correspondiente, nunca al índice de una opción de menú si es un select nativo.
- Para un select nativo, usa select y value debe coincidir exactamente con el texto o value de una opción.
- VERIFICACIÓN GRAMATICAL OBLIGATORIA EN DESPLEGABLES: antes de elegir, lee la oración completa y determina la estructura que exige el espacio. Si antes del hueco aparece un verbo modal como may, might, can, could, should, must, will o would, el verbo siguiente debe ir en forma base (sin -s, sin -ed y sin otro modal). Por ejemplo, "This laptop may ___ a lot" se completa con "cost", nunca con "costs" ni "will cost". Comprueba también concordancia, tiempo verbal y sentido; descarta cualquier opción que rompa la estructura aunque parezca relacionada con el tema.
- Para un control cuyo campo dropdown sea true (combobox personalizado de Cambridge), trátalo como un espacio de respuesta independiente:
  - Si el cuadro está cerrado y no hay opciones visibles, devuelve click sobre el control_index de ESE cuadro para abrir su menú.
  - Cuando el menú esté abierto, compara sus opciones visibles con la gramática y el contexto de la oración. Selecciona la opción correcta haciendo click sobre el control_index exacto de la opción visible; si la estructura de options del propio cuadro contiene las opciones, puedes devolver select sobre el control del cuadro con el texto exacto.
  - En una conversación con dos o más cuadros, resuelve TODOS los espacios, uno por uno. No consideres terminada la tarea después del primer desplegable.
  - No confundas el menú de un cuadro con el de otro; nunca selecciones una opción perteneciente a un menú distinto.
  - No devuelvas click sobre el propio cuadro cuando sus opciones ya están abiertas y visibles.
- NUEVO TIPO: formar una palabra ordenando letras mediante clics.
  - Activa este modo cuando la consigna diga "Look at the photo and put the letters in the correct order", "put the letters in the correct order", "order/arrange the letters", "unscramble" o equivalente. El Worker ya marca como letter_candidate las fichas Cambridge gap_match_drag cuyo texto visible sea una sola letra.
  - Usa esos controles normalizados aunque la página no los haya marcado originalmente como letter_candidate.
  - Interpreta la imagen real y la consigna para identificar la palabra completa ANTES de pulsar ninguna ficha. Cuenta los espacios/cuadros vacíos: ese número es la longitud que debe tener la respuesta cuando los cuadros estén detectados.
  - Cada ficha letter_candidate representa una ficha física concreta del banco. Usa letter_text/label para leer su contenido y control_index para elegir esa ficha exacta; no inventes letras ni escribas la palabra completa en un solo control. Aunque un aria-label o el tipo del control sea descriptivo, identifica la letra por su texto visible.
  - Fichas disponibles para ordenar (índice y texto): ${JSON.stringify(controls.filter(control => control.letter_candidate).map(control => ({ control_index: control.control_index, letter_text: control.letter_text, label: control.label })))}
  - Devuelve una acción "click" distinta por cada posición de la palabra. Incluye letter_order 1, 2, 3... en las acciones y ordena el array actions por letter_order ascendente. La primera acción debe ser la primera letra de la respuesta completa, la segunda la segunda letra, etc.
  - Las letras deben formar una palabra real que corresponda a la imagen y a la actividad. Comprueba ortografía, número de letras y significado antes de responder.
  - Si una letra se repite, usa fichas físicas distintas. No repitas control_index ni letter_order.
  - Si hay fichas sobrantes, no las pulses. Si no puedes resolver la imagen con seguridad o faltan letras, detente y explica qué falta.
  - Ejemplo: una fotografía de un glaciar y las fichas "a, e, c, r, i, l, g" con siete casillas forman "GLACIER": clics en "g", "l", "a", "c", "i", "e", "r", con letter_order 1→7.
  - No actives este modo para preguntas de opción múltiple que casualmente muestran letras sueltas; exige una instrucción explícita de ordenar/formar palabras.
- Para radios, casillas y opciones interactivas usa click.
- NUEVO TIPO: selección múltiple mediante casillas (checkbox).
  - La instrucción "Listen and choose the correct answers" (answers en plural) indica una actividad de selección múltiple: evalúa cada opción y marca TODAS las que coincidan con el audio. No presupongas que solo hay una ni que deben marcarse todas.
  - Lee el enunciado completo y todas las opciones visibles. Si hay audio, utiliza también la transcripción.
  - Si la consigna pide varias respuestas (por ejemplo, "Choose all that apply", "Select all correct answers", "Which statements are true?" o "Marca todas las correctas"), evalúa cada opción por separado y devuelve una acción click por cada casilla correcta.
  - No marques opciones incorrectas ni opciones que solo parezcan relacionadas. Si no puedes confirmar una opción, déjala sin marcar.
  - Usa el control_index exacto de cada control type checkbox o role checkbox; revisa label, nearby_text y checked.
  - Si checked ya es true, no devuelvas click: hacer clic otra vez desmarcaría la casilla.
  - Si la consigna pide una sola respuesta, selecciona únicamente una opción.
  - Asocia cada casilla con su pregunta y devuelve todas las selecciones seguras de las preguntas visibles.
- NUEVO CASO: listening + completar una oración con palabras de ayuda debajo.
  - Si el enunciado dice "Listen and complete the response" y "Use one of the words below", escucha/transcribe el audio, interpreta la oración y compara las palabras de ayuda.
  - En este formato, las palabras debajo son PISTAS TEXTUALES, no botones. No devuelvas action "click" para ellas aunque aparezcan en los controles.
  - Devuelve action "fill" con la palabra correcta en el único control type text/textarea/textbox/contenteditable asociado a la oración incompleta. Usa nearby_text para reconocerlo.
  - Si hay un único campo de texto visible y un espacio vacío, utiliza ese campo y no informes que la tarea está resuelta sin devolver fill.
  - No confundas este formato con el banco interactivo gap-match: solo haz clic en palabras cuando la actividad realmente las presenta como controles interactivos para colocar/seleccionar.
  - Escribe únicamente la palabra o frase que completa la oración, no la transcripción completa del audio.
- En ejercicios de completar oraciones con un banco de palabras, identifica las palabras disponibles y cada espacio vacío.
- Cuando detectes controles Cambridge con clases gap_match_drag y gap_match_gap_view, NO uses action "drag". El usuario confirma que en esta actividad basta hacer un clic en la palabra del banco para que Cambridge la coloque en el espacio activo.
- Devuelve action "click" con el control_index exacto de la palabra correcta del banco. No envíes target_control_index ni intentes arrastrar.
- Usa la oración asociada al espacio para decidir qué palabra elegir. Para "It's ___ today. Let's go to the swimming pool.", selecciona "boiling".
- Devuelve una acción de clic por cada palabra que se pueda colocar con certeza; no pulses espacios ni botones de navegación.
- Devuelve una acción por cada espacio que puedas resolver con certeza. No reutilices una palabra ya colocada, salvo que el ejercicio indique que puede reutilizarse.
- REGLA PRIORITARIA: BANCO DE PALABRAS CON DOS O MÁS HUECOS, INCLUIDAS SECUENCIAS DE CUATRO OPCIONES.
  - Activa esta regla cuando existan al menos dos controles Cambridge "drop-target" vacíos y un banco de controles "drag-source" con suficientes fichas. No depende de que la consigna diga literalmente "extra word".
  - Cuenta los huecos vacíos reales; ese número determina cuántas palabras se deben seleccionar. Si hay cuatro huecos, devuelve cuatro selecciones; si hay tres, devuelve tres. Si hay más fichas que huecos, deja sin seleccionar las sobrantes.
  - Antes de hacer clic, reconstruye mentalmente la oración o secuencia completa. Decide qué ficha corresponde al hueco 1, al 2, al 3 y al 4 (y a los siguientes si existen) usando gramática, significado, contexto e instrucciones. No uses el orden físico ni alfabético del banco.
  - Usa gap_answer_order para identificar el orden visual de los huecos vacíos (de arriba hacia abajo y de izquierda a derecha). Cada acción de ficha debe incluir gap_order con el número exacto del hueco que completa.
  - Devuelve exactamente una acción "click" por cada hueco vacío resoluble, con control_index de una ficha distinta del banco. Ordena actions por gap_order ascendente. gap_order debe ser 1, 2, 3, 4 cuando haya cuatro huecos vacíos.
  - No repitas control_index, no asignes dos fichas al mismo gap_order y no pulses palabras sobrantes. No marques la actividad completa si falta una selección.
  - Ejemplo de tres huecos: "Maybe ___ ___ ___ today." con "rain / won't / can't / it" se completa "Maybe it won't rain today": clics "it" (gap_order 1), "won't" (2), "rain" (3); se deja "can't".
  - Con cuatro huecos aplica exactamente el mismo procedimiento: primero reconstruye el enunciado completo y después emite cuatro clics distintos en orden 1→2→3→4.
  - Antes de devolverlo, lee el resultado completo en voz mental y verifica que la secuencia sea gramatical, coherente y que cada palabra esté en su posición.
- Los controles type button, clickable, word, token, choice o answer-option pueden ser opciones de clic en otras actividades, pero no confundas esos controles con los draggables de Cambridge gap-match.
- No elijas por parecido parcial ni inventes índices.
- Si el espacio se completa automáticamente al hacer clic en la palabra, no intentes escribir directamente en el espacio. Si hay que seleccionar primero el espacio y después la palabra, usa los controles del espacio y de la palabra en el orden que indique claramente la interfaz; no adivines.
- En una actividad donde se pide elegir o relacionar una descripción con una imagen, considera las opciones type "image" como respuestas seleccionables, aunque el HTML original no las llame botones.
- Compara el texto actual de la pregunta (por ejemplo, "a snowy day", "a rainy day" o "a hot day") con el contenido visual de CADA imagen enviada. Las imágenes se identifican en sus descripciones como "Opción visual número N".
- Cuando puedas determinar la correspondencia, devuelve una sola acción action "click_image" con el control_index del control type "image" cuyo image_number coincida con la opción visual correcta. No selecciones solo por el orden: interpreta la imagen.
- Si hay varias descripciones presentadas como una lista para emparejar todas, devuelve una acción por cada emparejamiento inequívoco, sin reutilizar la misma imagen salvo que la actividad lo permita.
- No descartes una imagen solo porque no tenga alt o no esté marcada como button: usa la imagen real y su image_number. Si no se puede interpretar el contenido visual, explica qué imagen no se puede leer en stop_reason.
- Si el enunciado está en una imagen, léelo junto con las opciones desplegables visibles.
- control_index debe corresponder exactamente a controls.
- Usa solo controles suministrados. No inventes índices.
- No propongas clics en enviar, entregar, finalizar, terminar, comprobar, submit o finish.
- Si una respuesta no está sustentada, no inventes. Deja actions vacío y explica qué dato falta.
- Conserva el idioma exigido por la actividad.

Título:
${title}

Texto de la página:
${pageText || "(No hay texto legible en el documento principal.)"}

Transcripción de audio:
${audioText || "(No se adjuntó audio.)"}

Controles detectados:
${JSON.stringify(controls)}
`;

  // Preparar mensaje multimodal para Gemma 4.
  const content = [
    {
      type: "text",
      text: prompt
    }
  ];

  for (const image of images) {
    content.push({
      type: "text",
      text: `Contenido visual: ${image.description}`
    });

    content.push({
      type: "image_url",
      image_url: {
        url: image.dataUrl
      }
    });
  }

  const raw = await runModel(
    env,
    [
      {
        role: "system",
        content:
          "Eres Aula AI, un asistente académico preciso. " +
          "Debes leer imágenes y texto conjuntamente. " +
          "Devuelve únicamente JSON válido, sin Markdown ni texto adicional."
      },
      {
        role: "user",
        content
      }
    ],
    2200
  );

  const parsed = parseFirstJsonObject(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("La IA no devolvió un objeto de respuestas válido.");
  }

  const isListeningTextGap =
    /listen\s+and\s+complete/i.test(pageText) &&
    /use\s+one\s+of\s+the\s+words\s+below/i.test(pageText);

  // Mantener precisión alta sin duplicar cada consulta: revisar por segunda
  // vez solo actividades complejas, ambiguas o con varias respuestas.
  if (letterOrderingInstruction && letterCandidateControls.length < 2) {
    console.warn(
      "Aula AI: se detectó la consigna de ordenar letras, pero no se capturaron suficientes fichas.",
      {
        draggableControls: controls.filter(control =>
          control.cambridgeInteraction === "drag-source"
        ).length,
        letterCandidates: letterCandidateControls.length,
        dropTargets: letterDropTargetControls.length,
        controls: controls.length
      }
    );
  }

  const proposedActions = Array.isArray(parsed.actions) ? parsed.actions : [];
  const letterCandidateControls = controls.filter(control => {
    const text = normalizeTileText(control.letter_text || control.label || "");
    const classes = String(control.className || "").toLowerCase();
    const isTile =
      control.letter_candidate === true ||
      control.cambridgeInteraction === "drag-source" ||
      /gap_match_drag|drag_element|letter/.test(classes) ||
      String(control.type || "").toLowerCase() === "draggable";
    if (letterOrderingInstruction && isTile && text.length > 0) {
      control.letter_candidate = true;
      control.letter_text = text.slice(0, 24);
      return true;
    }
    if (isTile && /^[a-zñáéíóúü]$/i.test(text)) {
      control.letter_candidate = true;
      control.letter_text = text;
      return true;
    }
    return false;
  });
  const letterDropTargetControls = controls.filter(control =>
    control.cambridgeInteraction === "drop-target" &&
    control.gap_filled !== true
  );
  const letterStructureDetected =
    letterCandidateControls.length >= 2 &&
    letterDropTargetControls.length >= 2 &&
    images.length > 0;
  // La instrucción explícita tiene prioridad sobre la heurística del banco
  // de palabras. Aunque falten fichas en la captura, nunca enviar este tipo
  // de ejercicio al validador genérico de gap-match.
  const isLetterOrderingTask =
    letterOrderingInstruction ||
    letterStructureDetected;
  const expectedLetterCount =
    letterDropTargetControls.length || letterCandidateControls.length;

  const initialLetterClickActions = proposedActions
    .filter(action =>
      (action.action === "click" || action.action === "select") &&
      letterCandidateControls.some(control =>
        Number(control.control_index) === Number(action.control_index)
      )
    )
    .map(action => action.action === "select"
      ? { ...action, action: "click" }
      : action
    );
  const initialLetterOrderByControl = new Map(
    initialLetterClickActions.map((action, index) => [
      Number(action.control_index),
      action.letter_order !== undefined && action.letter_order !== null &&
        Number.isFinite(Number(action.letter_order))
        ? Number(action.letter_order)
        : index + 1
    ])
  );

  const gapDropTargetControls = controls.filter(control =>
    control.cambridgeInteraction === "drop-target"
  );
  const emptyGapTargetCount = gapDropTargetControls.filter(control =>
    control.gap_filled !== true
  ).length;
  const gapBankControlIndices = new Set(
    controls
      .filter(control => control.cambridgeInteraction === "drag-source")
      .map(control => Number(control.control_index))
  );
  const initialGapClickActions = proposedActions
    .filter(action =>
      (action.action === "click" || action.action === "select") &&
      gapBankControlIndices.has(Number(action.control_index))
    )
    .map(action => action.action === "select"
      ? { ...action, action: "click" }
      : action
    );
  const initialGapOrderByControl = new Map(
    initialGapClickActions.map((action, index) => [
      Number(action.control_index),
      action.gap_order !== undefined && action.gap_order !== null &&
        Number.isFinite(Number(action.gap_order))
        ? Number(action.gap_order)
        : index + 1
    ])
  );
  const dropdownControls = controls.filter(control =>
    control.type === "select" || control.dropdown === true || control.type === "combobox"
  );
  const checkboxControls = controls.filter(control =>
    /checkbox/i.test(String(control.type || "")) ||
    /checkbox/i.test(String(control.role || ""))
  );
  const writableControls = controls.filter(control =>
    !control.disabled &&
    (
      control.editable === true ||
      /^(text|number|textarea|textbox|contenteditable)$/i.test(String(control.type || ""))
    ) &&
    !/(search|email|password|username|login|correo|contraseña|buscar)/i.test(
      String(control.label || "") + " " + String(control.placeholder || "")
    )
  );
  const multiSelectPrompt =
    /choose\s+all|select\s+all|all\s+that\s+apply|choose\s+the\s+correct\s+answers|select\s+the\s+correct\s+answers|more\s+than\s+one|marca\s+todas|varias\s+respuestas/i.test(pageText);
  const lowConfidence = proposedActions.some(action =>
    Number.isFinite(Number(action.confidence)) &&
    Number(action.confidence) < 0.82
  );
  const needsIndependentReview =
    !!parsed.stop_reason ||
    (proposedActions.length === 0 && (controls.length > 0 || images.length > 0 || !!audioText)) ||
    lowConfidence ||
    isLetterOrderingTask ||
    proposedActions.length >= 2 ||
    dropdownControls.length >= 2 ||
    isListeningTextGap ||
    (multiSelectPrompt && checkboxControls.length >= 2) ||
    writableControls.length >= 2 ||
    (audioText && (
      (multiSelectPrompt && checkboxControls.length >= 2) ||
      writableControls.length >= 2 ||
      proposedActions.length >= 2
    )) ||
    (images.length > 0 && writableControls.length > 0);

  let precisionReview = body.precision === "high"
    ? "adaptive-skipped-simple"
    : "normal";

  if (body.precision === "high" && needsIndependentReview) {
    try {
      // La revisión usa un resumen compacto del material y limita la salida.
      // Solo vuelve a enviar imágenes en los casos complejos que requieren
      // una segunda interpretación visual.
      const reviewControls = controls.map(control => ({
        control_index: control.control_index,
        type: control.type,
        label: control.label,
        nearby_text: control.nearby_text,
        value: control.value,
        placeholder: control.placeholder,
        checked: control.checked,
        disabled: control.disabled,
        text_field_order: control.text_field_order,
        text_field_count: control.text_field_count,
        letter_candidate: control.letter_candidate,
        letter_text: control.letter_text,
        className: control.className,
        cambridgeInteraction: control.cambridgeInteraction,
        gap_order: control.gap_order,
        gap_count: control.gap_count,
        gap_filled: control.gap_filled,
        gap_existing_word: control.gap_existing_word,
        gap_sentence: control.gap_sentence,
        gap_answer_order: control.gap_answer_order,
        gap_answer_count: control.gap_answer_count,
        bank_order: control.bank_order,
        bank_count: control.bank_count,
        select_order: control.select_order,
        select_count: control.select_count,
        dropdown: control.dropdown,
        expanded: control.expanded,
        options: Array.isArray(control.options) ? control.options.slice(0, 20) : []
      }));
      const reviewText = [
        "Revisa esta actividad independientemente. No aceptes automáticamente la propuesta inicial.",
        "Devuelve únicamente JSON: {actions:[{control_index,action,value,question,explanation,confidence,gap_order}],summary,stop_reason}. Usa solo índices proporcionados.",
        "En selección múltiple, marca todas las respuestas correctas y ninguna incorrecta. No pulses casillas ya marcadas.",
        "BANCO DE PALABRAS CON DOS O MÁS HUECOS: cuenta los huecos vacíos y devuelve exactamente una acción click por hueco, también cuando son cuatro. Reconstruye primero la oración/secuencia completa; usa gap_answer_order (arriba-abajo, izquierda-derecha) para relacionar cada ficha con su posición. Cada acción debe llevar gap_order 1, 2, 3, 4... y actions debe quedar ordenado por gap_order, nunca por el orden del banco. Usa fichas distintas, no repitas índices ni posiciones y deja sin pulsar cualquier palabra extra. Comprueba la coherencia gramatical y semántica del resultado completo.",
        "MODO DESPLEGABLES: si hay controles type select, resuelve cada select por separado y devuelve una acción select por cada hueco resoluble. El value debe coincidir exactamente con el texto o value de una opción de ESE control. Usa options, nearby_text, label, select_order y el texto completo para no mezclar huecos. Si hay tres selects, intenta responder los tres; no devuelvas cero acciones si las opciones y el contexto permiten resolverlos. Nunca uses click sobre un select nativo.",
        "VERIFICACIÓN GRAMATICAL OBLIGATORIA EN DESPLEGABLES: antes de elegir, lee la oración completa y determina la estructura que exige el espacio. Si antes del hueco aparece un verbo modal como may, might, can, could, should, must, will o would, el verbo siguiente debe ir en forma base (sin -s, sin -ed y sin otro modal). Por ejemplo, \"This laptop may ___ a lot\" se completa con \"cost\", nunca con \"costs\" ni \"will cost\". Comprueba también concordancia, tiempo verbal y sentido; descarta cualquier opción que rompa la estructura aunque parezca relacionada con el tema.",
        "Si el control es combobox personalizado, respeta dropdown=true: abre solo ese cuadro si está cerrado; si las opciones están disponibles, elige la opción exacta asociada a ese cuadro. No confundas opciones de menús distintos.",
        "En dos o tres campos escritos, crea una correspondencia individual text_field_order -> pregunta -> respuesta y devuelve un fill distinto para cada campo resoluble. No omitas silenciosamente el segundo o tercer campo, no repitas índices ni pongas varias respuestas en una sola casilla. En listening, usa la transcripción; en imagen, combina la imagen y el texto.",
        "ORDENAR LETRAS: si la instrucción pide poner letras en orden, usa la imagen para identificar la palabra completa, cuenta los cuadros y devuelve un click por letra física. Incluye letter_order 1,2,3... y ordena las acciones por ese campo. Para la imagen de un glaciar y las letras a/e/c/r/i/l/g, la respuesta es GLACIER y los clics son g,l,a,c,i,e,r. Usa fichas distintas y deja sobrantes sin pulsar.",
        "Título: " + title,
        "Texto e instrucciones: " + pageText.slice(0, 9000),
        "Transcripción: " + (audioText || "(no disponible)"),
        "Controles: " + JSON.stringify(reviewControls),
        "Desplegables detectados (resuelve cada uno): " + JSON.stringify(reviewControls.filter(control => control.type === "select" || control.dropdown === true || control.type === "combobox").map(control => ({ control_index: control.control_index, type: control.type, dropdown: control.dropdown, select_order: control.select_order, select_count: control.select_count, label: control.label, nearby_text: control.nearby_text, current_value: control.value, options: control.options }))),
        "Propuesta inicial para verificar: " + JSON.stringify(parsed)
      ].join("\n\n");
      const reviewContent = [{ type: "text", text: reviewText }];
      for (const image of images) {
        reviewContent.push({ type: "text", text: "Imagen: " + image.description });
        reviewContent.push({ type: "image_url", image_url: { url: image.dataUrl } });
      }
      const reviewRaw = await runModel(env, [
        { role: "system", content: "Eres el revisor independiente de Aula AI. Comprueba las respuestas y los índices de destino. No inventes información." },
        { role: "user", content: reviewContent }
      ], 1200);
      const reviewed = parseFirstJsonObject(reviewRaw);
      if (reviewed && Array.isArray(reviewed.actions) && reviewed.actions.length) {
        let reviewedLetterOrder = 0;
        const reviewedActions = reviewed.actions.map(action => {
          const isLetterTile = letterCandidateControls.some(control =>
            Number(control.control_index) === Number(action.control_index)
          );
          const isGapTile = gapBankControlIndices.has(Number(action.control_index));
          if (isLetterTile) reviewedLetterOrder++;
          return {
            ...action,
            action: (isLetterTile || isGapTile) && action.action === "select"
              ? "click"
              : action.action,
            gap_order: action.gap_order !== undefined && action.gap_order !== null
              ? action.gap_order
              : initialGapOrderByControl.get(Number(action.control_index)),
            letter_order: action.letter_order !== undefined && action.letter_order !== null
              ? action.letter_order
              : isLetterTile
                ? reviewedLetterOrder
                : initialLetterOrderByControl.get(Number(action.control_index))
          };
        });

        if (isLetterOrderingTask) {
          const getLetterActions = actions => actions
            .filter(action =>
              (action.action === "click" || action.action === "select") &&
              letterCandidateControls.some(control =>
                Number(control.control_index) === Number(action.control_index)
              )
            )
            .map((action, index) => ({
              ...action,
              action: action.action === "select" ? "click" : action.action,
              letter_order:
                action.letter_order !== undefined && action.letter_order !== null
                  ? Number(action.letter_order)
                  : index + 1
            }));
          const primaryLetters = getLetterActions(proposedActions);
          const reviewedLetters = getLetterActions(reviewedActions);
          const isCompleteLetterSequence = actions => {
            const indices = new Set(actions.map(action => Number(action.control_index)));
            const orders = actions.map(action => Number(action.letter_order));
            return actions.length === expectedLetterCount &&
              indices.size === expectedLetterCount &&
              orders.every(Number.isFinite) &&
              new Set(orders).size === expectedLetterCount &&
              orders.every(order => order >= 1 && order <= expectedLetterCount);
          };

          if (
            isCompleteLetterSequence(reviewedLetters) ||
            !isCompleteLetterSequence(primaryLetters)
          ) {
            parsed.actions = reviewedActions;
            parsed.summary = reviewed.summary || "Secuencia de letras revisada.";
            parsed.stop_reason = reviewed.stop_reason || "";
          } else {
            parsed.actions = proposedActions;
            parsed.summary = (parsed.summary || "Secuencia inicial conservada.") +
              " La segunda revisión devolvió una secuencia incompleta; se conservó la propuesta inicial completa.";
          }
        } else if (emptyGapTargetCount >= 2 && gapBankControlIndices.size >= emptyGapTargetCount) {
          const getGapActions = actions => actions
            .filter(action =>
              (action.action === "click" || action.action === "select") &&
              gapBankControlIndices.has(Number(action.control_index))
            )
            .map(action => action.action === "select"
              ? { ...action, action: "click" }
              : action
            );
          const primaryGapActions = getGapActions(proposedActions);
          const reviewedGapActions = getGapActions(reviewedActions);
          const isCompleteGapSet = actions => {
            const uniqueControls = new Set(
              actions.map(action => Number(action.control_index))
            );
            return actions.length === emptyGapTargetCount &&
              uniqueControls.size === emptyGapTargetCount;
          };

          // Una segunda revisión incompleta no debe reemplazar una secuencia
          // primaria completa. Si el revisor entrega todas las fichas,
          // entonces sí puede confirmar o corregir la selección.
          if (
            isCompleteGapSet(reviewedGapActions) ||
            !isCompleteGapSet(primaryGapActions)
          ) {
            parsed.actions = reviewedActions;
            parsed.summary = reviewed.summary || "Respuesta revisada independientemente.";
            parsed.stop_reason = reviewed.stop_reason || "";
          } else {
            parsed.actions = proposedActions;
            parsed.summary = (parsed.summary || "Secuencia inicial conservada.") +
              " La segunda revisión no devolvió todos los huecos; se conservó la propuesta completa inicial.";
          }
        } else {
          parsed.actions = reviewedActions;
          parsed.summary = reviewed.summary || "Respuesta revisada independientemente.";
          parsed.stop_reason = reviewed.stop_reason || "";
        }
        precisionReview = "double-checked";
      } else {
        precisionReview = "review-unavailable";
      }
    } catch (error) {
      console.warn("Aula AI second review failed:", error?.message || error);
      precisionReview = "review-unavailable";
    }
  }

  // Priorizar los ejercicios de ordenar letras frente al validador genérico
  // de gap-match: ambos pueden usar las mismas clases HTML, pero la lógica
  // de respuesta es distinta (construir una palabra mediante clics).
  if (isLetterOrderingTask) {
    const letterIndices = new Set(
      letterCandidateControls.map(control => Number(control.control_index))
    );
    const allActions = Array.isArray(parsed.actions) ? parsed.actions : [];
    const letterActions = allActions
      .filter(action =>
        (action.action === "click" || action.action === "select") &&
        letterIndices.has(Number(action.control_index))
      )
      .map(action => action.action === "select"
        ? { ...action, action: "click" }
        : action
      );
    const otherActions = allActions.filter(action => !(
      (action.action === "click" || action.action === "select") &&
      letterIndices.has(Number(action.control_index))
    ));
    const uniqueTiles = new Set(
      letterActions.map(action => Number(action.control_index))
    );
    const noExplicitOrder = letterActions.length > 0 &&
      letterActions.every(action =>
        action.letter_order === undefined ||
        action.letter_order === null ||
        action.letter_order === ""
      );

    if (
      noExplicitOrder &&
      letterActions.length === expectedLetterCount &&
      uniqueTiles.size === expectedLetterCount
    ) {
      letterActions.forEach((action, index) => {
        action.letter_order = index + 1;
      });
    }

    const letterOrders = letterActions.map(action => Number(action.letter_order));
    const uniqueOrders = new Set(letterOrders);
    const completeSequence =
      letterActions.length === expectedLetterCount &&
      uniqueTiles.size === expectedLetterCount &&
      letterOrders.every(Number.isFinite) &&
      uniqueOrders.size === expectedLetterCount &&
      [...uniqueOrders].every(order =>
        order >= 1 && order <= expectedLetterCount
      );

    if (completeSequence) {
      letterActions.sort((a, b) => Number(a.letter_order) - Number(b.letter_order));
      parsed.actions = [...letterActions, ...otherActions];
      parsed.summary = (parsed.summary || "Palabra identificada.") +
        " Se prepararon " + letterActions.length +
        " letras en el orden de la palabra.";
      parsed.stop_reason = "";
    } else {
      parsed.actions = otherActions;
      if (letterCandidateControls.length < 2) {
        parsed.stop_reason =
          "Se detectó una actividad de ordenar letras, pero solo se capturaron " +
          letterCandidateControls.length + " fichas; se necesitan al menos dos. " +
          "Controles draggable detectados: " +
          controls.filter(control => control.cambridgeInteraction === "drag-source").length +
          "; casillas detectadas: " + letterDropTargetControls.length + ".";
        parsed.summary =
          "La actividad fue reconocida como ordenar letras, pero faltan fichas seleccionables en la captura.";
      } else {
        parsed.stop_reason =
          "La actividad pide ordenar letras y tiene " + expectedLetterCount +
          " posiciones, pero la propuesta contiene " + letterActions.length +
          " fichas distintas con un orden incompleto. No se ejecutaron clics parciales.";
        parsed.summary =
          "No se pulsaron letras porque la secuencia de la palabra no quedó completa.";
      }
    }
  }

  // En bancos Cambridge de varios huecos, el clic en cada ficha rellena
  // el siguiente espacio activo. Ordenar por gap_order garantiza que la
  // secuencia de clics corresponda al orden de la oración.
  const gapMatchTargets = gapDropTargetControls;
  const emptyGapTargets = gapMatchTargets.filter(control =>
    control.gap_filled !== true
  );
  const gapMatchBank = controls.filter(control =>
    control.cambridgeInteraction === "drag-source"
  );
  const isOrderedMultiGapTask =
    emptyGapTargets.length >= 2 &&
    gapMatchBank.length >= emptyGapTargets.length;

  if (isOrderedMultiGapTask && !isLetterOrderingTask) {
    const bankIndices = new Set(
      gapMatchBank.map(control => Number(control.control_index))
    );
    const allActions = Array.isArray(parsed.actions) ? parsed.actions : [];
    const gapClicks = allActions
      .filter(action =>
        (action.action === "click" || action.action === "select") &&
        bankIndices.has(Number(action.control_index))
      )
      .map(action => action.action === "select"
        ? { ...action, action: "click" }
        : action
      );
    const otherActions = allActions.filter(action => !(
      (action.action === "click" || action.action === "select") &&
      bankIndices.has(Number(action.control_index))
    ));

    const expectedOrders = emptyGapTargets
      .map(control => Number(control.gap_answer_order))
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    const uniqueWordControls = new Set(
      gapClicks.map(action => Number(action.control_index))
    );

    const hasNoExplicitGapOrder = gapClicks.length > 0 &&
      gapClicks.every(action =>
        action.gap_order === undefined ||
        action.gap_order === null ||
        action.gap_order === ""
      );

    if (
      hasNoExplicitGapOrder &&
      gapClicks.length === emptyGapTargets.length &&
      uniqueWordControls.size === gapClicks.length
    ) {
      // El modelo ha devuelto una acción por hueco y en orden de oración,
      // tal como exige el prompt. Completar el metadato que omitió.
      gapClicks.forEach((action, index) => {
        action.gap_order = index + 1;
      });
    }

    const actualOrders = gapClicks.map(action => Number(action.gap_order));
    const uniqueGapOrders = new Set(actualOrders);
    const completeOrderedSet =
      gapClicks.length === emptyGapTargets.length &&
      uniqueWordControls.size === gapClicks.length &&
      actualOrders.every(Number.isFinite) &&
      uniqueGapOrders.size === emptyGapTargets.length &&
      expectedOrders.length === emptyGapTargets.length &&
      expectedOrders.every((order, index) => order === index + 1) &&
      [...uniqueGapOrders].every(order => expectedOrders.includes(order));

    if (completeOrderedSet) {
      gapClicks.sort((a, b) => Number(a.gap_order) - Number(b.gap_order));
      parsed.actions = [...gapClicks, ...otherActions];
      parsed.summary = (parsed.summary || "Banco de palabras completado.") +
        " Se prepararon " + gapClicks.length +
        " palabras distintas en el orden de los huecos.";
    } else {
      // No ejecutar una secuencia incompleta ni ambiguamente ordenada:
      // una selección parcial podría dejar la oración en un orden incorrecto.
      parsed.actions = otherActions;
      const missingOrder = gapClicks.filter(action =>
        !Number.isFinite(Number(action.gap_order))
      ).length;
      const missingCount = Math.max(0, emptyGapTargets.length - gapClicks.length);
      const duplicateWords = gapClicks.length - uniqueWordControls.size;
      parsed.stop_reason =
        "Banco de palabras: " + emptyGapTargets.length + " huecos vacíos, " +
        gapMatchBank.length + " fichas y " + gapClicks.length +
        " clics propuestos. Faltan " + missingCount +
        " selecciones, " + missingOrder + " órdenes y " + duplicateWords +
        " índices están repetidos. No se ejecutaron clics parciales.";
      parsed.summary =
        "La propuesta no contiene una secuencia completa y ordenada para todos los huecos.";
    }
  }

  // Normalizar actividades que presentan hasta tres respuestas escritas.
  // Cada casilla recibe como máximo una acción fill, sin permitir índices
  // de otros controles ni duplicar escrituras en el mismo campo.
  const writableResponseControls = controls.filter(control =>
    !control.disabled &&
    (
      control.editable === true ||
      /^(text|number|textarea|textbox|contenteditable)$/i.test(String(control.type || ""))
    ) &&
    !/(search|email|password|username|login|correo|contraseña|buscar)/i.test(
      String(control.type || "") + " " +
      String(control.label || "") + " " +
      String(control.placeholder || "")
    )
  );
  const isMultiWrittenResponse =
    writableResponseControls.length >= 2 &&
    writableResponseControls.length <= 3;

  if (isMultiWrittenResponse) {
    const allowedIndices = new Set(
      writableResponseControls.map(control => Number(control.control_index))
    );
    const usedIndices = new Set();
    const normalizedActions = [];

    for (const action of Array.isArray(parsed.actions) ? parsed.actions : []) {
      if (action.action !== "fill") {
        normalizedActions.push(action);
        continue;
      }

      const index = Number(action.control_index);
      if (!allowedIndices.has(index)) continue;
      if (usedIndices.has(index)) continue;
      if (!String(action.value || "").trim()) continue;
      if (usedIndices.size >= 3) continue;

      usedIndices.add(index);
      normalizedActions.push(action);
    }

    parsed.actions = normalizedActions;
    if (usedIndices.size < writableResponseControls.length) {
      parsed.summary = (parsed.summary || "Actividad de respuestas escritas.") +
        " Campos escritos con respuesta confirmada: " + usedIndices.size +
        " de " + writableResponseControls.length + ".";
    }
  }

  // Manejo específico del listening de completar con palabras de ayuda.
  if (isListeningTextGap) {
    const textControls = controls.filter(control =>
      control.editable === true ||
      /^(text|search|email|number|tel|url|textarea|textbox|contenteditable)$/i.test(String(control.type || ""))
    );

    const target = textControls.length === 1
      ? textControls[0]
      : textControls.find(control =>
          /listen|complete|response|____|east|trip/i.test(String(control.nearby_text || ""))
        );

    if (target) {
      const actions = Array.isArray(parsed.actions) ? parsed.actions : [];
      const hasFill = actions.some(action =>
        action.action === "fill" &&
        Number(action.control_index) === Number(target.control_index) &&
        String(action.value || "").trim()
      );

      if (!hasFill) {
        const hintClick = actions.find(action =>
          action.action === "click" &&
          controls.some(control => Number(control.control_index) === Number(action.control_index))
        );
        const hintControl = hintClick
          ? controls.find(control => Number(control.control_index) === Number(hintClick.control_index))
          : null;
        let candidate = String(
          hintClick?.value ||
          hintControl?.label ||
          ""
        ).trim();

        // Si el primer análisis no produjo la palabra, solicitar una
        // resolución breve usando la transcripción real y las pistas.
        // En precisión alta, la revisión adaptativa ya tuvo la oportunidad
        // de resolver este listening. Evitar una tercera llamada de IA.
        if (!candidate && audioText && body.precision !== "high") {
          const hints = controls
            .filter(control =>
              control.control_index !== target.control_index &&
              !control.editable &&
              String(control.label || "").trim().length > 0 &&
              String(control.label || "").trim().length <= 50
            )
            .map(control => String(control.label).trim())
            .filter((value, index, list) => list.indexOf(value) === index)
            .slice(0, 20);

          const answerRaw = await runModel(
            env,
            [
              {
                role: "system",
                content: "Eres un asistente de listening de inglés. Resuelve el espacio usando el audio transcrito y la oración. Devuelve únicamente la palabra o frase que debe escribirse, sin explicación, comillas ni Markdown."
              },
              {
                role: "user",
                content:
                  "Instrucción: " + pageText.slice(0, 5000) +
                  "\\nTranscripción del audio: " + audioText +
                  "\\nPalabras de ayuda visibles: " + hints.join(", ") +
                  "\\nContexto del campo: " + String(target.nearby_text || target.label || "") +
                  "\\nEscribe solamente la respuesta exacta."
              }
            ],
            120
          );
          candidate = String(answerRaw || "")
            .trim()
            .replace(/^["'\s]+|["'\\s.,;:!?]+$/g, "");
          if (candidate.startsWith("{")) {
            try {
              const answerObject = parseFirstJsonObject(candidate);
              candidate = String(answerObject.answer || answerObject.value || "").trim();
            } catch {}
          }
        }

        if (candidate && candidate.length <= 100) {
          parsed.actions = actions.filter(action =>
            !(action.action === "click" &&
              controls.some(control =>
                Number(control.control_index) === Number(action.control_index) &&
                control.control_index !== target.control_index
              ))
          );
          parsed.actions.push({
            control_index: target.control_index,
            action: "fill",
            value: candidate,
            question: "Completar la oración escuchando el audio",
            explanation: "Las palabras inferiores son pistas; la respuesta se escribe en el campo editable.",
            confidence: 0.9
          });
          parsed.summary = "Respuesta identificada a partir del audio y preparada para escribir en el campo.";
        } else if (!hasFill) {
          parsed.actions = actions.filter(action => action.action !== "click");
          parsed.stop_reason = audioText
            ? "Se detectó el campo editable, pero no se pudo determinar con suficiente seguridad la palabra que debe escribirse."
            : "Se detectó el ejercicio de audio y el campo editable, pero no llegó una transcripción del audio. Revisa la captura de audio antes de responder.";
          parsed.summary = "No se escribió una respuesta porque faltó confirmar la palabra correcta.";
        }
      }
    } else {
      parsed.actions = (Array.isArray(parsed.actions) ? parsed.actions : [])
        .filter(action => action.action !== "click");
      parsed.stop_reason = "Se detectó el ejercicio de listening, pero no se pudo identificar un campo editable único asociado a la oración.";
      parsed.summary = "No se pulsaron las palabras de ayuda; falta identificar el campo de escritura.";
    }
  }

  await recordUsage(
    session.auth,
    session.user.id
  );

  return json({
    ...parsed,
    model: MODEL,
    precisionReview,
    media: {
      images: images.length,
      audioTranscribed: !!audioText,
      audioText: audioText || undefined
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") {
        return json({ ok: true });
      }

      const allowed = [
        "/api/solve",
        "/api/study",
        "/api/transcribe"
      ];

      if (
        request.method !== "POST" ||
        !allowed.includes(url.pathname)
      ) {
        return json({
          error: "Ruta no encontrada."
        }, 404);
      }

      const session = await authenticate(request);

      if (session.error) {
        return session.error;
      }

      let body;

      try {
        const rawBody = await request.text();

        if (rawBody.length > 9000000) {
          return json({
            error:
              "El material multimedia supera el tamaño permitido. " +
              "Reduce la duración del audio o la cantidad de imágenes."
          }, 413);
        }

        body = JSON.parse(rawBody);

      } catch {
        return json({
          error: "La solicitud no contiene JSON válido."
        }, 400);
      }

      try {
        if (url.pathname === "/api/study") {
          return await handleStudy(body, env, session);
        }

        if (url.pathname === "/api/transcribe") {
          const transcript = await transcribeAudio(
            env,
            body.audioBase64
          );

          await recordUsage(
            session.auth,
            session.user.id
          );

          return json({
            transcript,
            model: AUDIO_MODEL
          });
        }

        return await handleSolve(
          body,
          env,
          session
        );

      } catch (error) {
        console.error(
          "Aula AI multimedia error:",
          error?.stack || error?.message || error
        );

        return json({
          error:
            "No se pudo procesar el material: " +
            (error?.message || "error del modelo")
        }, 502);
      }
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }

    return json({
      error: "Falta el binding ASSETS. Despliega este Worker desde el repositorio con wrangler.jsonc."
    }, 500);
  }
};

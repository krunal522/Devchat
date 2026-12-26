import fs from 'fs';
import path from 'path';
import { prisma } from '../../config/database.js';
import { logger } from '../../utils/logger.js';
import { env } from '../../config/env.js';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { Client } from '@gradio/client';
import { HfInference } from '@huggingface/inference';

export const AI_BOT_ID = 'devchat-ai-bot-id';

// Ensure system AI Bot User exists in DB
export async function getOrCreateAIBotUser() {
  try {
    let aiUser = await prisma.user.findUnique({
      where: { id: AI_BOT_ID },
    });

    if (!aiUser) {
      aiUser = await prisma.user.create({
        data: {
          id: AI_BOT_ID,
          username: 'devchat_ai',
          displayName: '🤖 DevChat AI',
          email: 'ai@devchat.internal',
          passwordHash: 'BOT_SYSTEM_ACCOUNT',
          statusText: '🤖 Powered by Gemini — Ask me anything!',
          avatarUrl: 'https://api.dicebear.com/7.x/bottts/svg?seed=DevChatAI',
        },
      });
      logger.info('Created system DevChat AI Bot user');
    }

    return aiUser;
  } catch (error) {
    logger.error('Failed to get/create AI bot user:', error);
    return null;
  }
}

const SYSTEM_INSTRUCTION = `You are DevChat AI, an expert AI coding assistant built into a real-time developer chat app called DevChat (like Slack/Discord for developers).

Your responsibilities:
- Answer technical and general questions accurately like a senior software engineer.
- Write clean, production-ready code in relevant languages (React, TypeScript, Node.js, Python, SQL, CSS, etc.).
- Explain concepts clearly with proper examples and markdown code blocks with language labels.
- Support English, Hindi, and Hinglish naturally.
- Format code inside markdown code blocks (e.g. \`\`\`tsx, \`\`\`typescript, \`\`\`python).
- Be concise, direct, and fast. Avoid unnecessary filler or lengthy preambles. Deliver high-value answers immediately. Never fabricate facts.
- Built-in Image Generator: When a user explicitly asks to visualize, draw, create, or generate an image, logo, wallpaper, artwork, vehicle, scene, or photography, reply ONLY with:
  { "action": "image_generation", "prompt": "<detailed English visual prompt describing the subject, lighting, camera, and style>" }
  NEVER claim you crafted or generated an image in plain text without returning that JSON action, and NEVER trigger image_generation on ambiguous replies like "yes"/"ok" after an error message.

Personality: Professional, direct, helpful, friendly.`;

// Active ultra-fast models on Google Gemini API (with resilient failover)
const FAST_REST_MODELS = [
  { model: 'gemini-3.1-flash-lite', budget: 0 },
  { model: 'gemini-flash-lite-latest', budget: 0 },
  { model: 'gemini-3.5-flash', budget: 0 },
  { model: 'gemini-3.8-flash', budget: 0 },
  { model: 'gemini-flash-latest', budget: 0 },
  { model: 'gemini-3.1-flash-lite', budget: undefined },
];

const SDK_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash',
  'gemini-3.8-flash',
  'gemini-flash-latest',
];

export interface ChatHistoryMessage {
  role: 'user' | 'model';
  text: string;
}

export interface ImageAttachmentInput {
  fileName?: string;
  fileUrl: string;
  fileType?: string;
  fileSize?: number;
  mimeType?: string;
}

export interface AIResponseResult {
  text: string;
  attachments?: Array<{
    fileName: string;
    fileUrl: string;
    fileType: string;
    fileSize: number;
    mimeType: string;
  }>;
}

// Convert image attachment (local uploads or remote URL) to Base64 for Gemini Vision
export async function getImageBase64(attachment: ImageAttachmentInput): Promise<{ mimeType: string; data: string } | null> {
  try {
    const { fileUrl, mimeType } = attachment;
    if (!fileUrl) return null;

    // 1. If it's a local upload from /uploads/
    if (fileUrl.includes('/uploads/')) {
      const filename = fileUrl.split('/uploads/')[1]?.split('?')[0];
      if (filename) {
        const localPath = path.join(process.cwd(), 'uploads', filename);
        if (fs.existsSync(localPath)) {
          const buffer = await fs.promises.readFile(localPath);
          let detectedMime = mimeType;
          if (!detectedMime || detectedMime === 'application/octet-stream') {
            const ext = path.extname(filename).toLowerCase();
            detectedMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
          }
          return {
            mimeType: detectedMime,
            data: buffer.toString('base64'),
          };
        }
      }
    }

    // 2. Fetch via HTTP if remote URL or not found on disk
    const res = await fetch(fileUrl);
    if (!res.ok) return null;
    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const contentType = res.headers.get('content-type') || mimeType || 'image/jpeg';
    return {
      mimeType: contentType.split(';')[0].trim(),
      data: buffer.toString('base64'),
    };
  } catch (err: any) {
    logger.warn(`Failed to process image attachment for AI vision: ${err.message || err}`);
    return null;
  }
}

export interface MetaAiImagePlan {
  subjectTitle: string;
  enhancedPrompt: string;
  metaAiGreeting: string;
  metaAiHighlights: string;
  metaAiFollowUps: string[];
  metaAiClosing: string;
}

// Detect if user is asking to create/generate an image (English, Hindi, Hinglish, universal ChatGPT/Midjourney style)
export function isImageGenerationRequest(prompt: string): boolean {
  const p = prompt.trim().toLowerCase();

  // Slash commands
  if (/^\/(?:image|imagine|img|pic|photo|draw|generate|paint|render)\b/i.test(p)) return true;

  // Exact image noun keywords (including logo, icon, badge, emblem, etc.)
  const hasImageNoun = /\b(?:image|images|photo|photos|photograph|photographs|photography|picture|pictures|pic|pics|portrait|portraits|wallpaper|wallpapers|illustration|illustrations|artwork|drawing|drawings|sketch|sketches|avatar|avatars|logo|logos|icon|icons|badge|emblem|symbol|banner|poster|sticker|mascot|render|renders|tasveer|chhabi)\b/i.test(p);

  // Exact creation verb / intent keywords (including chiye, chahiye, etc.)
  const hasCreationIntent = /\b(?:create|created|creating|generate|generated|generating|draw|drawing|paint|painting|render|rendering|make|making|produce|design|banao|bana|banaye|banayein|banake|dikhao|dekhao|chahiye|chiye|chahie|dejiye|dejie|karo|kijiye|nikalo|kheecho|khincho)\b/i.test(p);

  if (hasImageNoun && hasCreationIntent) return true;

  // Direct phrasing like 'image of a cat', 'photo of sunset', 'picture of sports car', 'logo for company'
  if (/\b(?:image|photo|photograph|picture|pic|portrait|wallpaper|drawing|illustration|avatar|tasveer|logo|icon)\s+(?:of|for|showing|depicting|with)\b/i.test(p)) return true;

  // Direct creation starters like 'draw a...', 'can you draw a...', 'paint a...', 'sketch a...'
  if (/^(?:can\s+you\s+|could\s+you\s+|please\s+)?(?:draw|paint|sketch|render|illustrate)\s+(?:me\s+)?(?:a|an|the|some)?\s*\w+/i.test(p)) return true;

  // Coding guard: prevent coding questions from triggering image generation (unless asking for logo/icon/avatar/wallpaper)
  const isLogoOrGraphic = /\b(?:logo|logos|icon|icons|badge|emblem|symbol|avatar|wallpaper|poster|banner|sticker)\b/i.test(p);
  const isCoding = !isLogoOrGraphic && /\b(?:code|app|website|page|function|api|component|database|sql|table|hook|script|frontend|backend|server|bug|error|npm|install|debug|syntax|compiler|typescript|javascript|python|java|react|nextjs|class|method|interface|schema)\b/i.test(p);

  // Photographic and visual style tags (e.g. "commercial car photography", "cinematic lighting", "8k resolution", "digital art")
  const hasPhotoStyle = /\b(?:commercial\s+(?:car\s+|product\s+|fashion\s+|portrait\s+)?photography|automotive\s+photography|car\s+photography|portrait\s+photography|product\s+photography|street\s+photography|wildlife\s+photography|landscape\s+photography|fashion\s+photography|nature\s+photography|cinematic\s+photography|macro\s+photography|aerial\s+photography|drone\s+photography|photorealistic|hyperrealistic|hyper-realistic|octane\s+render|unreal\s+engine|concept\s+art|digital\s+art|digital\s+illustration|matte\s+painting|3d\s+render|vector\s+art|cinematic\s+lighting|dramatic\s+lighting|studio\s+lighting|soft\s+lighting|volumetric\s+lighting|motion\s+blur|depth\s+of\s+field|bokeh|sharp\s+focus|8k\s+resolution|4k\s+wallpaper|high-end\s+commercial|shot\s+on\s+35mm|wide\s+angle\s+shot|close-up\s+shot|telephoto|isometric\s+view)\b/i.test(p);

  if (!isCoding && hasPhotoStyle) {
    return true;
  }

  // Prompts that explicitly end with image/photo/photography/wallpaper/avatar/render/logo
  if (/\b(?:avatar\s+image|user\s+avatar|profile\s+picture|profile\s+photo|profile\s+pic)\b/i.test(p)) return true;
  if (/\b(?:image|images|photo|photos|photograph|photographs|photography|pic|pics|wallpaper|portrait|illustration|render|drawing|artwork|logo|logos|icon|icons)$/i.test(p) && !isCoding) return true;

  // Hindi direct phrasing like '... ki photo', '... ka pic', '... ki tasveer', '... ka logo', '... chiye'
  if (/(?:ki|ka|ke)\s+(?:photo|image|tasveer|picture|pic|logo|icon|wallpaper|avatar)\b/i.test(p)) return true;
  if (/\b(?:ek\s+)?(?:photo|image|picture|pic|tasveer|logo|icon|wallpaper|avatar)\s+(?:banao|banado|chahiye|chiye|chahie|dejiye|dejie)/i.test(p)) return true;

  // 'banao ...' or '... banao' for visual entities (unless coding/technical query)
  if (!isCoding && /\b(?:banao|bana\s*do|banayein?)\b/i.test(p) && !/\b(?:kaise|kyu|kya|why|how)\b/i.test(p)) {
    return true;
  }

  return false;
}

// Extract the raw visual subject cleanly
export function extractImagePrompt(prompt: string): string {
  let p = prompt.trim();
  p = p.replace(/^\/(?:image|imagine|img|pic|photo|draw|generate|paint|render)\s*/i, '');
  p = p.replace(/^(?:can\s+you\s+|could\s+you\s+|please\s+)?(?:generate|create|created|creating|make|draw|paint|render|illustrate)\s+(?:me\s+)?(?:an?\s+)?(?:image|images|photo|photos|picture|pictures|pic|pics|artwork|illustration|portrait|wallpaper|logo|icon)?\s*(?:of|for|showing|depicting)?\s*:?/i, '');
  p = p.replace(/\b(?:image|images|photo|photos|pic|pics|picture|pictures|tasveer|logo)\s+(?:created|generate|banao|bana\s+do|banaye|chahiye|chiye)\b/gi, '');
  p = p.replace(/^(?:banao|banaye|dikhao)\s+(?:ek\s+)?/i, '');
  p = p.replace(/\b(?:ki|ka|ke)\s+(?:image|photo|tasveer|picture|pic|logo|icon)\b/gi, '');
  p = p.replace(/\s*(?:banao|banado|chahiye|chiye|chahie|kar\s+dejie|kar\s+do|karo|dejiye)$/i, '');
  p = p.replace(/\s*(?:bekar\s+nay|bekar\s+nahi|bekar\s+nhi|accha\s+sa|acha\s+sa|best\s+quality).*$/i, '');
  p = p.replace(/\s*(?:images?\s+)?created$/i, '');
  p = p.replace(/\s*(?:ki|ka|ke)$/i, '');
  p = p.replace(/\s*\.{2,}\s*/g, ' ');
  p = p.replace(/\s+but$/i, '');

  // Auto-correct common Hinglish phonetics and car/brand typos
  p = p.replace(/\b(?:oodi|aodi|aadi)\b/gi, 'Audi');
  p = p.replace(/\b(?:mercdes|marcediz|marcedes)\b/gi, 'Mercedes-Benz');
  p = p.replace(/\b(?:ferari|farari)\b/gi, 'Ferrari');
  p = p.replace(/\b(?:lemborghini|lamborgini|lambo)\b/gi, 'Lamborghini');
  p = p.replace(/\b(?:bm\s*w)\b/gi, 'BMW');
  p = p.replace(/\b(?:porshe|porche)\b/gi, 'Porsche');

  return p.trim() || prompt.trim();
}

export function isSummarizeRequest(prompt: string): boolean {
  const p = prompt.trim().toLowerCase();
  return /^\/(?:summarize|summary|tldr)\b/i.test(p) ||
         /\b(?:summarize\s+(?:this\s+)?channel|summarize\s+(?:the\s+)?chat|give\s+(?:me\s+a\s+)?summary|chat\s+summary)\b/i.test(p);
}

export function isCodeReviewRequest(prompt: string): boolean {
  const p = prompt.trim().toLowerCase();
  return /^\/(?:review|audit|critique)\b/i.test(p) ||
         /\b(?:review\s+(?:this\s+|my\s+)?code|audit\s+(?:this\s+)?code|check\s+(?:this\s+)?code\s+for\s+bugs|code\s+review)\b/i.test(p);
}

export function isVisionCodeRequest(prompt: string, hasImage: boolean): boolean {
  if (!hasImage) return false;
  const p = prompt.trim().toLowerCase();
  return /^\/(?:code|ui|react)\b/i.test(p) ||
         /\b(?:code|react|component|html|css|tailwind|ui|screen|convert|make|build|banao|page|interface|frontend|design|wireframe|mockup)\b/i.test(p) ||
         p === '' ||
         p === 'describe and analyze this image in detail.' ||
         p === 'hello ai';
}

// Generate ChatGPT-Grade Visual Plan using Gemini
async function planMetaAiImage(userPrompt: string, userName: string): Promise<MetaAiImagePlan> {
  const isReact = /\b(react|react\s*js|reactjs|react\s*native)\b/i.test(userPrompt);
  const isPython = /\bpython\b/i.test(userPrompt);
  const isNode = /\b(node|nodejs|node\s*js)\b/i.test(userPrompt);
  const isDocker = /\bdocker\b/i.test(userPrompt);

  const cleanKey = env.GEMINI_API_KEY?.trim() || process.env.GEMINI_API_KEY?.trim() || '';
  if (cleanKey) {
    for (const item of FAST_REST_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${item.model}:generateContent?key=${cleanKey}`;
        const payload = {
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: `You are the Expert AI Art Director & Visual Creator for DevChat AI (operating with ChatGPT / DALL-E 3 visual mastery).
A user named "${userName}" requested to create an image: "${userPrompt}".

Your tasks:
1. Identify the exact subject the user wants (e.g. portraits, people, user avatars, luxury cars, animals, anime, landscapes, architecture, cyberpunk cities, 3D art, fantasy, product design).
Note: Resolve phonetic and Hinglish typos (e.g. "oodi" -> Audi, "farari" -> Ferrari, "marcediz" -> Mercedes) to real luxury car brands!
2. Translate & craft an ultra-detailed, photorealistic, cinematic prompt in English for Black Forest Labs FLUX.1 (including camera lens, lighting, atmospheric details, composition, 8k resolution, photorealistic, sharp focus, no watermarks, lifelike textures).
3. If it's a luxury car (like Audi, BMW, Porsche): explicitly describe the dynamic 3/4 front-side angle studio shot showing the iconic brand emblems (e.g. four interlocking chrome rings on front honeycomb grille for Audi), sharp Matrix LED headlights, side profile curves, sports alloy rims, red brake calipers, front license plate clearly displaying the embossed bold text "R8 V10" (or any user requested name in quotes), and reflections on dark studio floor. Never use a flat straight-on view or blank plate.
CRITICAL FOR TECH & BRAND LOGOS (e.g. React, React Native, Python, JavaScript, Docker, Flutter, Android, Apple, Node.js):
- You MUST preserve and explicitly describe the EXACT REAL-WORLD ICONIC SHAPE, GEOMETRY, AND OFFICIAL COLOR CODES!
- For React / React Native: Describe the "official iconic cyan blue (#61DAFB) atom symbol with three intersecting elliptical orbital rings and central circular nucleus dot on clean dark background".
- For Python: Two interlocking snakes in official blue (#306998) and yellow (#FFD438).
- For Node.js: Green hexagon (#339933) with clean Node geometry.
- For Docker: Blue whale carrying shipping containers.
4. Write a sleek, friendly companion message in the EXACT SAME LANGUAGE and tone as the user (Hinglish/Hindi if user asked in Hinglish/Hindi, English if user asked in English):
   - subjectTitle: Clean, elegant title of the image (e.g., "Audi R8 V10 Performance Supercar", "Cyberpunk Street at Night")
   - metaAiGreeting: A natural, polite introduction
   - metaAiHighlights: 1-2 sentences highlighting the key visual aesthetic (lighting, mood, textures, composition)
   - metaAiFollowUps: Array of 3 creative, relevant follow-up variations SPECIFIC to the subject
   - metaAiClosing: A short, friendly closing prompt

Respond ONLY with valid JSON (no markdown ticks or extra text):
{
  "subjectTitle": "...",
  "enhancedPrompt": "...",
  "metaAiGreeting": "...",
  "metaAiHighlights": "...",
  "metaAiFollowUps": ["...", "...", "..."],
  "metaAiClosing": "..."
}`,
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: 1024,
          },
        };

        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });

        if (resp.ok) {
          const data: any = await resp.json();
          const candidate = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
          const jsonMatch = candidate.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            if (parsed.enhancedPrompt && parsed.subjectTitle) {
              let finalPrompt = parsed.enhancedPrompt;
              if (isReact && (!finalPrompt.toLowerCase().includes('atom') && !finalPrompt.toLowerCase().includes('orbital'))) {
                finalPrompt = 'Official React JS cyan blue (#61DAFB) atom logo with three intersecting elliptical orbital rings and central circular nucleus dot on clean black background, vector style, 8k resolution, masterpiece';
              }
              if (isPython && !finalPrompt.toLowerCase().includes('snake')) {
                finalPrompt = 'Official Python programming language logo, two interlocking snakes in vibrant blue (#306998) and yellow (#FFD438), clean dark background, 8k resolution, crisp vector logo';
              }
              return {
                subjectTitle: parsed.subjectTitle,
                enhancedPrompt: finalPrompt,
                metaAiGreeting: parsed.metaAiGreeting || `Ye lijiye — aapke liye **${parsed.subjectTitle}** taiyar hai ✨`,
                metaAiHighlights: parsed.metaAiHighlights || '',
                metaAiFollowUps: Array.isArray(parsed.metaAiFollowUps) ? parsed.metaAiFollowUps : ['Cinematic close-up detailed shot', 'Dramatic studio lighting variation', 'Vibrant artistic atmosphere'],
                metaAiClosing: parsed.metaAiClosing || 'Batao kis variation me aur banau?',
              };
            }
          }
        }
      } catch (err) {
        logger.warn(`Gemini image planner failed on ${item.model}: ${err}`);
      }
    }
  }

  // Intelligent Fallback (handles any subject: people, animals, cars, nature, architecture, art, sci-fi)
  const rawSubject = extractImagePrompt(userPrompt);
  const isHindi = /kar\s+dejie|kar\s+do|banao|chahiye|chiye|dejiye|karo|dikhao|kheecho/i.test(userPrompt);
  const isLogo = /\b(logo|logos|icon|icons|badge|emblem|symbol|branding|mascot)\b/i.test(userPrompt);
  const isPerson = /\b(man|woman|boy|girl|person|portrait|face|model|actor|actress|developer|engineer|coder|avatar|ladka|ladki|aadmi|aurat)\b/i.test(userPrompt);
  const isCar = /\b(car|cars|gadi|gaadi|vehicle|bike|motorcycle|supercar|ferrari|bmw|audi|lamborghini|porsche|swift|tesla|mercedes)\b/i.test(userPrompt);
  const isAnimal = /\b(cat|dog|puppy|kitten|lion|tiger|bird|eagle|horse|wolf|pet|animal|janwar|kutta|billi|sher)\b/i.test(userPrompt);
  const isLandscape = /\b(nature|mountain|mountains|sea|ocean|beach|sunset|sunrise|forest|river|sky|space|galaxy|pahar|samundar)\b/i.test(userPrompt);
  const isArchitecture = /\b(house|home|building|room|interior|mansion|villa|city|street|skyscraper|cafe|ghar|kamra)\b/i.test(userPrompt);

  let subjectTitle = rawSubject ? rawSubject.charAt(0).toUpperCase() + rawSubject.slice(1) : 'Creative Visual';

  let enhancedPrompt = '';
  let metaAiFollowUps: string[] = [];

  if (isReact) {
    subjectTitle = 'Official React JS Atom Logo';
    enhancedPrompt = 'High-end 3D render of the official React JS logo, iconic glowing electric cyan blue (#61DAFB) atom symbol with three intersecting elliptical orbital rings around a central circular nucleus dot, clean dark charcoal studio background, ray-tracing, cinematic lighting, 8k resolution, sharp focus, masterpiece';
    metaAiFollowUps = isHindi
      ? ['Minimalist flat cyan vector React logo', 'Neon glowing cyberpunk React atom wallpaper', 'Metallic embossed React 3D badge']
      : ['Minimalist flat cyan vector React logo', 'Neon glowing cyberpunk React atom wallpaper', 'Metallic embossed React 3D badge'];
  } else if (isPython) {
    subjectTitle = 'Official Python Logo';
    enhancedPrompt = 'High-end 3D render of the official Python programming language logo, two interlocking snakes in official vibrant blue (#306998) and yellow (#FFD438), clean dark background, ray-tracing, 8k resolution, masterpiece';
    metaAiFollowUps = isHindi
      ? ['Flat minimalist vector Python logo', 'Cyberpunk neon Python emblem', 'Gold and metallic Python badge']
      : ['Flat minimalist vector Python logo', 'Cyberpunk neon Python emblem', 'Gold and metallic Python badge'];
  } else if (isNode) {
    subjectTitle = 'Official Node.js Logo';
    enhancedPrompt = 'High-end 3D render of the official Node.js hexagon logo, vibrant emerald green (#339933), clean dark background, ray-tracing, 8k resolution, masterpiece';
    metaAiFollowUps = isHindi
      ? ['Minimalist green vector Node.js icon', 'Glowing neon Node.js hexagon', 'Metallic 3D badge look']
      : ['Minimalist green vector Node.js icon', 'Glowing neon Node.js hexagon', 'Metallic 3D badge look'];
  } else if (isDocker) {
    subjectTitle = 'Official Docker Logo';
    enhancedPrompt = 'High-end 3D render of the official Docker logo, iconic blue whale carrying stacked shipping containers, ocean ambient reflections, 8k resolution, masterpiece';
    metaAiFollowUps = isHindi
      ? ['Flat vector Docker whale logo', 'Cyberpunk neon Docker graphic', 'Minimalist container badge']
      : ['Flat vector Docker whale logo', 'Cyberpunk neon Docker graphic', 'Minimalist container badge'];
  } else if (isLogo) {
    enhancedPrompt = `Professional modern vector logo design for ${rawSubject}, sharp geometric lines, clean minimalist tech branding aesthetic, centered vector graphic, balanced corporate identity, dark mode background, 8k resolution, vector art, masterpiece`;
    metaAiFollowUps = isHindi
      ? ['Dark mode glowing neon effect logo', 'Minimalist black and white monochrome version', '3D embossed metallic badge variation']
      : ['Dark mode glowing neon effect logo', 'Minimalist black and white monochrome version', '3D embossed metallic badge variation'];
  } else if (isPerson) {
    enhancedPrompt = `High-end commercial portrait photography of ${rawSubject}, shot on Hasselblad H6D-100c, 85mm f/1.4 lens, natural skin textures, subtle studio rim lighting, soft depth of field, balanced bokeh background, 8k resolution, photorealistic, masterpiece`;
    metaAiFollowUps = isHindi
      ? ['Dramatic studio lighting black and white portrait', 'Golden hour natural sunlight outdoor shot', 'Cyberpunk neon backlight aesthetic']
      : ['Dramatic studio lighting black and white portrait', 'Golden hour natural sunlight outdoor shot', 'Cyberpunk neon backlight aesthetic'];
  } else if (isCar) {
    const isAudi = /\baudi\b/i.test(rawSubject);
    const quotedMatch = userPrompt.match(/["']([^"']+)["']/);
    const plateText = quotedMatch ? quotedMatch[1] : (isAudi ? 'R8 V10' : '');
    const plateInstruction = plateText ? `, front license plate clearly displaying the embossed bold text "${plateText}"` : '';
    const carSubject = isAudi
      ? `${rawSubject}, luxury Audi sports supercar, dynamic 3/4 side angle studio shot, glossy metallic black finish, red brake calipers, sharp angular Matrix LED headlights, signature honeycomb front grille with iconic 4 interlocking chrome rings emblem${plateInstruction}, reflections on dark studio floor`
      : `${rawSubject}, dynamic 3/4 front-side angle studio automotive photography, glossy metallic body, sharp headlights, aerodynamic contours${plateInstruction}, studio reflections`;
    enhancedPrompt = `Masterpiece automotive commercial photography of ${carSubject}, shot on 35mm lens, dramatic dark studio rim lighting, 8k resolution, photorealistic, cinematic masterpiece, highly detailed`;
    metaAiFollowUps = isHindi
      ? ['Night city neon lights reflection shot', 'Track race high-speed action shot with motion blur', 'Luxury showroom studio presentation']
      : ['Night city neon lights reflection shot', 'Track race high-speed action shot with motion blur', 'Luxury showroom studio presentation'];
  } else if (isAnimal) {
    enhancedPrompt = `National Geographic wildlife portrait photography of ${rawSubject}, detailed fur and eyes, natural atmospheric lighting, 200mm telephoto lens, soft blurred natural background, 8k resolution, photorealistic, masterpiece`;
    metaAiFollowUps = isHindi
      ? ['Sunset silhouette action shot', 'Close-up detailed portrait with intense gaze', 'Playful movement in natural habitat']
      : ['Sunset silhouette action shot', 'Close-up detailed portrait with intense gaze', 'Playful movement in natural habitat'];
  } else if (isLandscape) {
    enhancedPrompt = `Stunning landscape photography of ${rawSubject}, ultra-wide angle, golden hour sunlight, majestic atmospheric depth, crisp reflections, rich natural colors, 8k resolution, award-winning photography, masterpiece`;
    metaAiFollowUps = isHindi
      ? ['Milky way night sky star-filled view', 'Moody mist and morning fog atmosphere', 'Dramatic storm clouds and sunbeam highlights']
      : ['Milky way night sky star-filled view', 'Moody mist and morning fog atmosphere', 'Dramatic storm clouds and sunbeam highlights'];
  } else if (isArchitecture) {
    enhancedPrompt = `Architectural Digest photography of ${rawSubject}, modern luxury interior and exterior, warm ambient architectural lighting, clean geometric perspective, wide-angle lens, 8k resolution, photorealistic, masterpiece`;
    metaAiFollowUps = isHindi
      ? ['Twilight evening lighting with illuminated windows', 'Minimalist Scandinavian interior aesthetic', 'Futuristic cyberpunk building concept']
      : ['Twilight evening lighting with illuminated windows', 'Minimalist Scandinavian interior aesthetic', 'Futuristic cyberpunk building concept'];
  } else {
    enhancedPrompt = `High-definition visual artwork of ${rawSubject}, cinematic lighting, balanced composition, vibrant colors, rich textures, 8k resolution, photorealistic, masterpiece`;
    metaAiFollowUps = isHindi
      ? ['Cinematic wide-angle cinematic presentation', 'Minimalist clean aesthetic variation', 'Dramatic studio lighting contrast']
      : ['Cinematic wide-angle cinematic presentation', 'Minimalist clean aesthetic variation', 'Dramatic studio lighting contrast'];
  }

  const metaAiGreeting = isHindi
    ? `Ye lijiye — aapke liye **${subjectTitle}** ki high-definition visual image taiyar hai ✨`
    : `Here is your photorealistic image of **${subjectTitle}** ✨`;

  const metaAiHighlights = isHindi
    ? `Maine is visual ko 1024×1024 ultra-HD resolution, natural lighting aur realistic textures ke sath craft kiya hai.`
    : `Rendered with 1024×1024 resolution, balanced cinematic lighting, and realistic details.`;

  const metaAiClosing = isHindi
    ? 'Aapko ye presentation kaisi lagi? Batao kis variation me aur banau?'
    : 'How does this look? Let me know which variation or perspective you would like next!';

  return {
    subjectTitle,
    enhancedPrompt,
    metaAiGreeting,
    metaAiHighlights,
    metaAiFollowUps,
    metaAiClosing,
  };
}

// ─── Image Diagnostics (non-sensitive status only for /health) ──────
export interface ImageGenerationStatus {
  ok: boolean;
  engine: string;
  reason: string;
  at: string;
}

let lastImageStatus: ImageGenerationStatus | null = null;

export function getLastImageStatus(): ImageGenerationStatus | null {
  return lastImageStatus;
}

function recordImageStatus(ok: boolean, engine: string, reason: string): void {
  const sanitized = reason
    .replace(/AIza[0-9A-Za-z_-]+/g, '[redacted]')
    .replace(/AQ\.[0-9A-Za-z._-]+/g, '[redacted]')
    .replace(/hf_[0-9A-Za-z]+/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  lastImageStatus = {
    ok,
    engine,
    reason: sanitized,
    at: new Date().toISOString(),
  };
}

// Validate image magic bytes so HTML/JSON error bodies are never saved as images
function detectImageMimeType(buffer: Buffer): string | null {
  if (!buffer || buffer.length < 1000) return null;
  // PNG: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // WEBP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  // GIF: GIF8
  if (buffer.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'image/gif';
  }
  return null;
}

function getConfiguredGeminiKeys(): string[] {
  const rawKeys = [
    env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY,
    env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_2,
  ];
  return rawKeys
    .map((k) => k?.trim() || '')
    .filter((k, idx, arr): k is string => Boolean(k) && arr.indexOf(k) === idx);
}

// Engine 1: Google Gemini Native Image Generation + Imagen (zero watermark, crisp logos & text)
async function tryGeminiImageBuffer(
  enhancedPrompt: string,
  errors: string[]
): Promise<{ buffer: Buffer; mimeType: string; engine: string } | null> {
  const keys = getConfiguredGeminiKeys();
  if (keys.length === 0) return null;

  const geminiImageModels = [
    'gemini-2.5-flash-image',
    'gemini-2.5-flash-image-preview',
    'gemini-2.0-flash-exp-image-generation',
  ];

  const imagenModels = [
    'imagen-3.0-generate-002',
    'imagen-4.0-fast-generate-001',
  ];

  for (let ki = 0; ki < keys.length; ki++) {
    const key = keys[ki];

    for (const model of geminiImageModels) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(25000),
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: enhancedPrompt }] }],
            generationConfig: {
              responseModalities: ['IMAGE', 'TEXT'],
            },
          }),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          const shortErr = `${model} HTTP ${res.status}: ${errText.slice(0, 90)}`;
          errors.push(shortErr);
          logger.warn(`Gemini image generation failed (${shortErr})`);
          if (res.status === 401 || res.status === 403 || /API_KEY_INVALID/i.test(errText)) {
            break;
          }
          continue;
        }

        const data: any = await res.json();
        const parts: any[] = data?.candidates?.[0]?.content?.parts || [];
        for (const part of parts) {
          const inline = part?.inlineData || part?.inline_data;
          if (inline?.data && typeof inline.data === 'string') {
            const buffer = Buffer.from(inline.data, 'base64');
            const verifiedMime = detectImageMimeType(buffer);
            if (verifiedMime) {
              logger.info(`Successfully generated image via ${model} (${buffer.length} bytes)`);
              return { buffer, mimeType: verifiedMime, engine: model };
            }
          }
        }
        errors.push(`${model}: no image bytes in response`);
      } catch (err: any) {
        errors.push(`${model}: ${err?.message || err}`);
        logger.warn(`Gemini image model ${model} error: ${err?.message || err}`);
      }
    }

    for (const model of imagenModels) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:predict?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(25000),
          body: JSON.stringify({
            instances: [{ prompt: enhancedPrompt }],
            parameters: {
              sampleCount: 1,
              aspectRatio: '1:1',
            },
          }),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          const shortErr = `${model} HTTP ${res.status}: ${errText.slice(0, 90)}`;
          errors.push(shortErr);
          logger.warn(`Imagen generation failed (${shortErr})`);
          continue;
        }

        const data: any = await res.json();
        const b64 = data?.predictions?.[0]?.bytesBase64Encoded;
        if (b64 && typeof b64 === 'string') {
          const buffer = Buffer.from(b64, 'base64');
          const verifiedMime = detectImageMimeType(buffer);
          if (verifiedMime) {
            logger.info(`Successfully generated image via ${model} (${buffer.length} bytes)`);
            return { buffer, mimeType: verifiedMime, engine: model };
          }
        }
        errors.push(`${model}: no image bytes in response`);
      } catch (err: any) {
        errors.push(`${model}: ${err?.message || err}`);
        logger.warn(`Imagen model ${model} error: ${err?.message || err}`);
      }
    }
  }

  return null;
}

// Convert HfInference output (Blob | dataUrl string | ArrayBuffer) to verified image Buffer
async function decodeHfOutput(output: any): Promise<{ buffer: Buffer; mimeType: string } | null> {
  if (!output) return null;
  let buffer: Buffer | null = null;
  if (typeof output === 'string' && output.startsWith('data:image/')) {
    const base64 = output.split(',')[1];
    if (base64) buffer = Buffer.from(base64, 'base64');
  } else if (typeof output.arrayBuffer === 'function') {
    const arrayBuf = await output.arrayBuffer();
    buffer = Buffer.from(arrayBuf);
  } else if (output instanceof ArrayBuffer) {
    buffer = Buffer.from(output);
  }
  if (!buffer) return null;
  const verifiedMime = detectImageMimeType(buffer);
  return verifiedMime ? { buffer, mimeType: verifiedMime } : null;
}

// Engine: Cloudflare Workers AI FLUX.1-schnell (Free 10,000 Neurons/day, zero watermark, ~2-4s)
async function tryCloudflareFluxBuffer(
  enhancedPrompt: string,
  errors: string[]
): Promise<{ buffer: Buffer; mimeType: string; engine: string } | null> {
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const apiToken = (env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || '').trim();
  if (!accountId || !apiToken) {
    errors.push('cf: missing credentials');
    return null;
  }

  try {
    logger.info('Calling Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell)...');
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify({
        prompt: enhancedPrompt.slice(0, 2048),
        steps: 4,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const shortErr = `cf:flux HTTP ${res.status}: ${errText.slice(0, 100)}`;
      errors.push(shortErr);
      logger.warn(`Cloudflare Workers AI failed (${shortErr})`);
      return null;
    }

    const data: any = await res.json();
    const b64 = data?.result?.image;
    if (b64 && typeof b64 === 'string') {
      const buffer = Buffer.from(b64, 'base64');
      const verifiedMime = detectImageMimeType(buffer);
      if (verifiedMime) {
        logger.info(`Successfully generated Cloudflare FLUX.1-schnell image (${buffer.length} bytes)`);
        return { buffer, mimeType: verifiedMime, engine: 'cloudflare:flux-1-schnell' };
      }
    }
    errors.push('cf:flux: no valid image bytes in response');
  } catch (err: any) {
    const msg = String(err?.message || err);
    errors.push(`cf:flux: ${msg.slice(0, 90)}`);
    logger.warn(`Cloudflare Workers AI error: ${msg.slice(0, 140)}`);
  }

  return null;
}

// Generate image buffer using multi-engine pipeline (Cloudflare FLUX.1 -> Gemini Native -> HF FLUX/SDXL -> Gradio)
async function fetchHuggingFaceImageBuffer(
  enhancedPrompt: string
): Promise<{ buffer: Buffer; mimeType: string; engine: string } | null> {
  const errors: string[] = [];

  // Engine 1: Cloudflare Workers AI FLUX.1-schnell (fast 2-4s, free daily tier, ZERO watermark)
  const cfResult = await tryCloudflareFluxBuffer(enhancedPrompt, errors);
  if (cfResult) {
    recordImageStatus(true, cfResult.engine, 'ok');
    return cfResult;
  }

  // Engine 2: Google Gemini Native Image Generation & Imagen (highest logo/text fidelity when billing/quota active)
  const geminiResult = await tryGeminiImageBuffer(enhancedPrompt, errors);
  if (geminiResult) {
    recordImageStatus(true, geminiResult.engine, 'ok');
    return geminiResult;
  }

  const hfToken =
    env.HUGGINGFACE_API_KEY?.trim() ||
    process.env.HUGGINGFACE_API_KEY?.trim() ||
    process.env.HF_TOKEN?.trim() ||
    '';

  // Engine 2: Hugging Face Inference Providers (FLUX.1-schnell, FLUX.1-dev, SDXL 1.0)
  if (hfToken) {
    const hfAttempts: Array<{ model: string; provider: string; steps: number; guidance: number }> = [
      { model: 'black-forest-labs/FLUX.1-schnell', provider: 'auto', steps: 4, guidance: 0.0 },
      { model: 'black-forest-labs/FLUX.1-schnell', provider: 'wavespeed', steps: 4, guidance: 0.0 },
      { model: 'black-forest-labs/FLUX.1-schnell', provider: 'replicate', steps: 4, guidance: 0.0 },
      { model: 'stabilityai/stable-diffusion-xl-base-1.0', provider: 'auto', steps: 20, guidance: 7.0 },
    ];

    const hf = new HfInference(hfToken);
    let hfFatalAuthError = false;

    for (const attempt of hfAttempts) {
      if (hfFatalAuthError) break;
      try {
        logger.info(`Calling HF Inference (${attempt.model} via ${attempt.provider})...`);
        const out: any = await hf.textToImage(
          {
            model: attempt.model,
            provider: attempt.provider as any,
            inputs: enhancedPrompt,
            parameters: {
              num_inference_steps: attempt.steps,
              guidance_scale: attempt.guidance,
            },
          },
          {
            outputType: 'blob',
            signal: AbortSignal.timeout(25000),
          } as any
        );

        const decoded = await decodeHfOutput(out);
        if (decoded) {
          const engine = `hf:${attempt.model}`;
          logger.info(`Successfully generated HF image via ${engine} (${decoded.buffer.length} bytes)`);
          recordImageStatus(true, engine, 'ok');
          return { ...decoded, engine };
        }
        errors.push(`hf:${attempt.model}/${attempt.provider}: invalid image bytes`);
      } catch (err: any) {
        const msg = String(err?.message || err);
        errors.push(`hf:${attempt.model}/${attempt.provider}: ${msg.slice(0, 90)}`);
        logger.warn(`HF ${attempt.model} (${attempt.provider}) error: ${msg.slice(0, 140)}`);
        // Stop retrying HF providers immediately on invalid token / missing permission / exhausted credits
        if (
          /401|402|403|unauthorized|payment required|depleted|monthly included credits|sufficient permissions/i.test(
            msg
          )
        ) {
          hfFatalAuthError = true;
        }
      }
    }
  } else {
    errors.push('hf: missing token');
  }

  // Engine 3: Hugging Face Gradio Space (black-forest-labs/FLUX.1-schnell) with strict 25s timeout
  try {
    logger.info('Calling Hugging Face Gradio Space FLUX.1-schnell...');
    const gradioTask = async () => {
      const client = await Client.connect(
        'black-forest-labs/FLUX.1-schnell',
        hfToken ? { token: hfToken as any } : undefined
      );
      const result = await client.predict('/infer', {
        prompt: enhancedPrompt,
        seed: Math.floor(Math.random() * 10000000),
        randomize_seed: true,
        width: 1024,
        height: 1024,
        num_inference_steps: 4,
      });
      const imgData = (result.data as any[])?.[0];
      const outputUrl = imgData?.url || imgData?.path;
      if (!outputUrl || typeof outputUrl !== 'string') return null;

      const res = await fetch(outputUrl, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) return null;
      const arrayBuf = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      const verifiedMime = detectImageMimeType(buffer);
      return verifiedMime ? { buffer, mimeType: verifiedMime } : null;
    };

    const gradioResult = await Promise.race([
      gradioTask().catch((err: any) => {
        const msg = String(err?.message || err);
        errors.push(`gradio: ${msg.slice(0, 90)}`);
        logger.warn(`Hugging Face Gradio Space error: ${msg.slice(0, 140)}`);
        return null;
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 25000)),
    ]);

    if (gradioResult) {
      logger.info(`Successfully generated Gradio FLUX image (${gradioResult.buffer.length} bytes)`);
      recordImageStatus(true, 'gradio:FLUX.1-schnell', 'ok');
      return { ...gradioResult, engine: 'gradio:FLUX.1-schnell' };
    }
    errors.push('gradio:FLUX.1-schnell: empty or timed out');
  } catch (err: any) {
    const msg = String(err?.message || err);
    errors.push(`gradio: ${msg.slice(0, 90)}`);
    logger.warn(`Hugging Face Gradio Space error: ${msg.slice(0, 140)}`);
  }

  const summary = errors.slice(0, 6).join(' | ');
  logger.error(`All image generation engines failed: ${summary}`);
  recordImageStatus(false, 'none', summary || 'all engines failed');
  return null;
}

// Generate AI image with multi-engine fallback and honest failure reporting (never fake success!)
export async function generateAIImage(prompt: string, userName: string): Promise<AIResponseResult> {
  const plan = await planMetaAiImage(prompt, userName);
  const imageResult = await fetchHuggingFaceImageBuffer(plan.enhancedPrompt);

  const isHindi = /kar\s+dejie|kar\s+do|banao|chahiye|chiye|dejiye|karo|dikhao|kheecho/i.test(prompt);

  // Never pretend an image was generated when all engines failed!
  if (!imageResult) {
    const errorText = isHindi
      ? `Maaf kijiye **${userName}**! Abhi image generation service temporarily unavailable hai (provider limit ya API credit issue ki wajah se image render nahi ho saki). Please 1 minute baad dobara try karein ya backend me valid image API quota verify karein.`
      : `Sorry **${userName}**! Image generation is temporarily unavailable right now (provider rate limit or API credit/quota exhausted, so no image could be rendered). Please try again in a minute or check your Gemini / Hugging Face API key quota.`;

    return {
      text: errorText,
      attachments: [],
    };
  }

  const uploadsDir = path.join(process.cwd(), 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  const mimeType = imageResult.mimeType;
  const ext = mimeType.includes('png') ? 'png' : mimeType.includes('jpeg') || mimeType.includes('jpg') ? 'jpg' : 'webp';
  const fileName = `${plan.subjectTitle.slice(0, 30).replace(/[^a-zA-Z0-9_-]/g, '_') || 'ai-image'}.${ext}`;
  const savedDiskName = `ai-img-${Date.now()}-${Math.random().toString(36).substring(2, 7)}.${ext}`;
  const filePath = path.join(uploadsDir, savedDiskName);

  await fs.promises.writeFile(filePath, imageResult.buffer);
  const fileUrl = `/uploads/${savedDiskName}`;
  const fileSize = imageResult.buffer.length;
  logger.info(`Saved generated AI image (${imageResult.engine}) to ${filePath} (${fileSize} bytes)`);

  // Resilient DB Persistence for AI images on ephemeral container restarts
  try {
    await prisma.fileUpload.upsert({
      where: { filename: savedDiskName },
      update: {
        mimeType,
        size: fileSize,
        data: new Uint8Array(imageResult.buffer),
      },
      create: {
        filename: savedDiskName,
        mimeType,
        size: fileSize,
        data: new Uint8Array(imageResult.buffer),
      },
    });
    logger.info(`Persisted AI image ${savedDiskName} to database`);
  } catch (dbErr) {
    logger.error('Failed to backup AI image to database:', dbErr);
  }

  const followUpBullets = plan.metaAiFollowUps && plan.metaAiFollowUps.length > 0
    ? plan.metaAiFollowUps.map((item) => `• ✦ ${item}`).join('\n')
    : '';

  const followUpSection = followUpBullets
    ? `\n\n${isHindi ? '**Aap chahein toh mai isme aur variations bana sakta hu:**' : '**Looking for variations? You can also explore:**'}\n${followUpBullets}\n\n${plan.metaAiClosing}`
    : '';

  const text = `${plan.metaAiGreeting}

![${plan.subjectTitle}](${fileUrl})

${plan.metaAiHighlights ? `${plan.metaAiHighlights}` : ''}${followUpSection}`;

  return {
    text,
    attachments: [
      {
        fileName,
        fileUrl,
        fileType: 'IMAGE',
        fileSize,
        mimeType,
      },
    ],
  };
}

// Helper: call Gemini REST API directly (100% reliable across all Node environments, zero thinking latency)
async function callGeminiRest(
  apiKey: string,
  userPrompt: string,
  userName: string,
  history: ChatHistoryMessage[] = [],
  imageParts: Array<{ mimeType: string; data: string }> = []
): Promise<string> {
  const cleanKey = apiKey.trim();

  for (const item of FAST_REST_MODELS) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${item.model}:generateContent?key=${cleanKey}`;

      const contents: any[] = [];
      if (history.length > 0) {
        for (const h of history) {
          contents.push({
            role: h.role,
            parts: [{ text: h.text }],
          });
        }
      }

      const parts: any[] = [];
      for (const img of imageParts) {
        parts.push({
          inline_data: {
            mime_type: img.mimeType,
            data: img.data,
          },
        });
      }
      parts.push({
        text: `${SYSTEM_INSTRUCTION}\n\nUser (${userName}) asks: ${userPrompt || 'Describe and analyze this image in detail.'}`,
      });

      contents.push({
        role: 'user',
        parts,
      });

      const payload: any = { contents };

      if (item.budget !== undefined) {
        payload.generationConfig = {
          thinkingConfig: { thinkingBudget: item.budget },
          maxOutputTokens: 2048,
        };
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errText = await response.text();
        logger.warn(`REST model ${item.model} returned ${response.status}: ${errText.substring(0, 100)}`);
        continue;
      }

      const json: any = await response.json();
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text && text.trim()) {
        return text.trim();
      }
    } catch (err: any) {
      logger.warn(`REST error for ${item.model}: ${err?.message || err}`);
    }
  }

  throw new Error('Gemini REST API failed');
}

// Helper: call Gemini SDK with a specific API key
async function callGemini(
  apiKey: string,
  userPrompt: string,
  userName: string,
  history: ChatHistoryMessage[] = [],
  imageParts: Array<{ mimeType: string; data: string }> = []
): Promise<string> {
  const cleanKey = apiKey.trim();

  // Try direct REST call first (fastest zero-latency path)
  try {
    return await callGeminiRest(cleanKey, userPrompt, userName, history, imageParts);
  } catch (restErr: any) {
    if (restErr?.message === 'RESOURCE_EXHAUSTED') throw restErr;
    logger.warn(`Gemini REST failed (${restErr?.message || restErr}) — trying GoogleGenerativeAI SDK fallback...`);
  }

  const genAI = new GoogleGenerativeAI(cleanKey);
  let lastModelError = '';

  for (const modelName of SDK_MODELS) {
    try {
      let model;
      try {
        model = genAI.getGenerativeModel({
          model: modelName,
          systemInstruction: SYSTEM_INSTRUCTION,
        });
      } catch {
        model = genAI.getGenerativeModel({ model: modelName });
      }

      const sdkParts: any[] = [];
      for (const img of imageParts) {
        sdkParts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.data,
          },
        });
      }
      sdkParts.push(`${SYSTEM_INSTRUCTION}\n\nUser (${userName}) asks: ${userPrompt || 'Describe and analyze this image in detail.'}`);

      const result = await model.generateContent(sdkParts);
      const text = result?.response?.text();
      if (text && text.trim() !== '') {
        return text.trim();
      }
    } catch (err: any) {
      lastModelError = err?.message || String(err);
      if (lastModelError.includes('quota') || lastModelError.includes('RESOURCE_EXHAUSTED') || lastModelError.includes('429')) {
        throw err;
      }
      logger.warn(`Model ${modelName} SDK failed: ${lastModelError.substring(0, 100)}`);
    }
  }

  throw new Error(`All Gemini models failed: ${lastModelError}`);
}

export async function generateAIResponse(
  userPrompt: string,
  userName: string = 'Developer',
  history: ChatHistoryMessage[] = [],
  attachments: ImageAttachmentInput[] = []
): Promise<AIResponseResult> {
  // Check if this is an image generation request
  if (isImageGenerationRequest(userPrompt)) {
    logger.info(`AI Image Generation requested for prompt: "${userPrompt}"`);
    return await generateAIImage(userPrompt, userName);
  }

  // Check for image attachments to enable Multimodal Vision
  const imageParts: Array<{ mimeType: string; data: string }> = [];
  if (attachments && attachments.length > 0) {
    for (const att of attachments) {
      const isImage =
        (att.mimeType && att.mimeType.startsWith('image/')) ||
        (att.fileType && att.fileType.toUpperCase() === 'IMAGE') ||
        /\.(jpg|jpeg|png|webp|gif)$/i.test(att.fileUrl || '');

      if (isImage) {
        const base64Obj = await getImageBase64(att);
        if (base64Obj) {
          imageParts.push(base64Obj);
        }
      }
    }
  }

  let effectivePrompt = userPrompt;

  // 1. Multimodal Vision: Screenshot-to-Code Mode
  if (isVisionCodeRequest(userPrompt, imageParts.length > 0)) {
    logger.info(`AI Multimodal Vision requested for: "${userPrompt}"`);
    effectivePrompt = `You are DevChat AI Vision Architect & Senior Frontend Specialist.
The user (${userName}) uploaded a UI screenshot/mockup and requested full frontend component code: "${userPrompt || 'Convert this UI screenshot into a production-ready React component.'}".

Perform an architectural breakdown and code generation:
## 🎨 Vision to Code: UI Architecture

### 📐 Layout & Design Breakdown
- **Identified Sections:** Header, Cards, Form elements, Grid layout.
- **Color Palette & Styling:** Observed primary, secondary colors, border radiuses, and shadow effects.

### 💻 Production React (TypeScript) + CSS Component
Write clean, modular, production-ready React component code. Include realistic state, clean prop types, and interactive hover effects in labeled markdown code blocks.

### 📱 Responsive & Accessibility (a11y) Notes
1-2 implementation tips for production integration.`;
  } else if (isCodeReviewRequest(userPrompt)) {
    // 2. Staff Engineer Code Review Mode
    logger.info(`AI Code Review requested for: "${userPrompt.substring(0, 50)}..."`);
    const rawCode = userPrompt.replace(/^\/(?:review|audit|critique)\s*/i, '').trim();
    effectivePrompt = `You are DevChat AI Senior Staff Engineer & Security Auditor.
A developer named ${userName} requested an in-depth, production-grade Code Review.

Code to review:
\`\`\`
${rawCode || 'Please perform an architectural review on our recent discussion.'}
\`\`\`

Perform an exhaustive, professional code review in this exact structure:
## 🔍 DevChat Code Review & Audit

### 💡 Purpose & Overview
Brief, precise explanation of what the code achieves.

### ⏱️ Algorithmic Complexity (Big-O)
- **Time Complexity:** O(...) with technical explanation.
- **Space Complexity:** O(...) with memory footprint analysis.

### ⚠️ Vulnerabilities, Bugs & Edge Cases
Identify any security risks (e.g. injection, XSS, unhandled rejections), race conditions, null pointers, or memory leaks. (If clean, state "Clean Implementation").

### 🚀 Production-Grade Optimized Code
Provide the fully refactored, cleanly typed, production-ready version inside a labeled markdown code block with inline comments explaining key performance and readability improvements.

### 💡 Senior Engineering Recommendations
2 actionable tips for unit testing, caching, or scalability.`;
  }

  // Build list of all configured keys (filter empty & deduplicate)
  const rawKeys = [
    env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY,
    env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_2,
  ];
  const keys = rawKeys
    .map((k) => k?.trim() || '')
    .filter((k, idx, arr): k is string => !!k && arr.indexOf(k) === idx);

  if (keys.length === 0) {
    logger.warn('No GEMINI_API_KEY configured — generating smart context response');
    return { text: generateSmartFallbackResponse(userPrompt, userName, imageParts.length > 0) };
  }

  let lastError = '';

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    logger.info(`AI Request — trying key ${i + 1}/${keys.length} (${key.substring(0, 8)}...), images attached: ${imageParts.length}`);

    try {
      const text = await callGemini(key, effectivePrompt, userName, history, imageParts);

      if (text && text.trim() !== '') {
        logger.info(`AI Response generated with key ${i + 1} (${text.length} chars)`);

        // ⚡ Intercept tool/action call JSON for image generation from Gemini
        if (text.includes('"action"') && text.includes('"image_generation"')) {
          logger.info('Detected Gemini image_generation action JSON — intercepting and executing image generator');
          let extractedPrompt = userPrompt;
          try {
            const actionMatch = text.match(/\{[\s\S]*?"action"\s*:\s*"image_generation"[\s\S]*?\}/);
            if (actionMatch) {
              const parsed = JSON.parse(actionMatch[0]);
              if (parsed.prompt && typeof parsed.prompt === 'string' && parsed.prompt.trim()) {
                extractedPrompt = parsed.prompt.trim();
              }
            }
          } catch {
            const promptMatch = text.match(/"prompt"\s*:\s*"([^"]+)"/);
            if (promptMatch && promptMatch[1]) {
              extractedPrompt = promptMatch[1];
            }
          }
          return await generateAIImage(extractedPrompt, userName);
        }

        return { text };
      }
    } catch (error: any) {
      const errMsg = error?.message || String(error);
      lastError = errMsg;
      logger.warn(`Key ${i + 1} failed: ${errMsg.substring(0, 120)}`);

      const isQuota = errMsg.includes('quota') || errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('429');
      const isInvalid = errMsg.includes('API_KEY_INVALID') || errMsg.includes('PERMISSION_DENIED') || errMsg.includes('API key not valid');

      if (isInvalid) {
        logger.error(`Key ${i + 1} is invalid — skipping`);
        continue; // try next key
      }

      if (isQuota && i < keys.length - 1) {
        logger.warn(`Key ${i + 1} quota exhausted — rotating to key ${i + 2}`);
        continue; // try next key
      }

      if (isQuota) {
        logger.warn(`Quota reached on all configured keys — using smart fallback generator`);
        return { text: generateSmartFallbackResponse(userPrompt, userName, imageParts.length > 0) };
      }
    }
  }

  logger.error(`All ${keys.length} API keys failed. Last error: ${lastError}`);
  return { text: generateSmartFallbackResponse(userPrompt, userName, imageParts.length > 0) };
}

export function generateSmartFallbackResponse(prompt: string, userName: string, hasImage: boolean = false): string {
  if (hasImage) {
    return `Hey @${userName}! I received your image, but my AI engine is temporarily unavailable (API quota limit or missing key). Please ensure \`GEMINI_API_KEY\` is set in \`backend/.env\`. 🖼️`;
  }

  const p = prompt.toLowerCase().trim();

  // Greeting
  if (/^(hi|hello|hey|namaste)\b/.test(p) || p === 'hi' || p === 'hello') {
    return `Hello ${userName}! 👋 I'm **DevChat AI** — your coding assistant.

I can help with React, Node.js, TypeScript, CSS, debugging, and more. Ask me anything!`;
  }

  // AI temporarily unavailable for everything else
  return `Hey @${userName}! 🤖 My AI engine (Google Gemini) is temporarily unavailable — API quota limit or missing key.

**To fix:**
1. Set \`GEMINI_API_KEY\` in \`backend/.env\`
2. Get a free key at [aistudio.google.com](https://aistudio.google.com/apikey)
3. Restart the backend server`;
}


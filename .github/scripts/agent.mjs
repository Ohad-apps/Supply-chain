import fs from 'fs';
import path from 'path';
import http from 'http';
import vm from 'vm';
import { execFileSync } from 'child_process';
import { chromium } from 'playwright';

const apiKey = process.env.NVIDIA_API_KEY;
const title = process.env.ISSUE_TITLE || '';
const body = process.env.ISSUE_BODY || '';
const labelsRaw = process.env.ISSUE_LABELS || '';
const isFastMode = labelsRaw
  .split(',')
  .map(l => l.trim().toLowerCase())
  .includes('fast');

const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';
const SUBPATH_PREFIX = '/app-preview';
const LOCAL_BASE = `http://localhost:4173${SUBPATH_PREFIX}/`;
const ROOT_DIR = process.cwd();

const CORE_FILES = new Set(['index.html', 'style.css', 'app.js']);
const BLOCKED_ROOT_FILES = new Set(['agent.mjs', 'package.json', 'package-lock.json']);
const EXTRA_FILE_REGEX = /^[a-zA-Z0-9_-]+\.(js|json|svg)$/i;

function isAllowedFile(fileName) {
  if (BLOCKED_ROOT_FILES.has(fileName.toLowerCase())) return false;
  if (CORE_FILES.has(fileName)) return true;
  return EXTRA_FILE_REGEX.test(fileName);
}

if (!apiKey) {
  console.error("Missing NVIDIA_API_KEY secret!");
  process.exit(1);
}

// זיהוי חכם לפי תוכן ה-Issue: האם צריך data.json והאם יש ג'ויסטיק/בקרי גרירה
const dataExists = fs.existsSync('data.json');
const issueText = `${title}\n${body}`;
const shouldModifyData = /\b(data\.json|cards?|items?|questions?|words?|dataset|content|database|list)\b|כרטיס|שאלות|מילים|מאגר|תוכן|נתונים/i.test(issueText);
const expectsJoystick = /\b(joystick|thumbstick|virtual\s*stick)\b|ג'ויסטיק|גויסטיק|היגוי/i.test(issueText);

console.log(`⚡ Speed mode: ${isFastMode ? 'FAST (flash/direct models first)' : 'STANDARD (reasoning models first)'}`);
console.log(`📊 Data mode: ${shouldModifyData ? 'EDIT/CREATE data.json' : dataExists ? 'PRESERVE existing data.json' : 'NO data.json needed'}`);

function getRepoFiles(dir = '.', fileList = {}) {
  const ignore = new Set(['.git', 'node_modules', '.github', 'package-lock.json', 'agent.mjs']);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignore.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      getRepoFiles(fullPath, fileList);
    } else if (/\.(html|css|js|mjs|json|svg)$/i.test(entry.name)) {
      fileList[fullPath] = fs.readFileSync(fullPath, 'utf8');
    }
  }
  return fileList;
}

const repoFiles = getRepoFiles();
const contextStr = Object.entries(repoFiles)
  .map(([file, content]) => {
    if (file === 'data.json' && !shouldModifyData) {
      try {
        const parsed = JSON.parse(content);
        const sample = Array.isArray(parsed) ? parsed.slice(0, 3) : parsed;
        return `--- FILE: data.json (EXISTING - DO NOT REWRITE! Total items: ${Array.isArray(parsed) ? parsed.length : 'object'}. Sample schema below) ---\n${JSON.stringify(sample, null, 2)}`; } catch (_) { return `--- FILE: data.json (EXISTING - DO NOT REWRITE! First 500 chars) ---\n${content.slice(0, 500)}`;
      }
    }
    return `--- FILE: ${file} ---\n${content}`;
  })
  .join('\n\n');

const dataInstruction = shouldModifyData
  ? `4. "data.json": Valid JSON file matching the issue requirements (output "data.json" FIRST, using compact formatting so it never truncates).`
  : dataExists
    ? `4. "data.json": ALREADY EXISTS AND IS LOCKED FOR THIS ISSUE. Do NOT output or modify "data.json" — save tokens and only output the code files you are updating.`
    : `4. "data.json": OPTIONAL. Only create "data.json" if the app explicitly requires a large structured dataset; otherwise keep all configuration/state inside "app.js".`;

const basePrompt = `You are a senior web and game developer building high-polish, mobile-first interactive web apps and games.
Solve this GitHub issue by creating or updating the files in the repository:
Title: ${title}
Description:
${body}

Current repository files:
${contextStr || '(Empty repository - creating from scratch)'}

CRITICAL OUTPUT & ARCHITECTURE RULES:
1. HYBRID ARCHITECTURE (Root Directory Only - NO subfolders):
   - Core files: "index.html", "style.css", and "app.js" (plus optional "data.json" only if needed).
   - Do NOT create extra .js or .svg files (inline any SVG icons inside HTML/CSS and keep all JS modular inside "app.js").
   - Output ONLY the files that need to be created or modified!
2. RELATIVE PATHS ONLY (GitHub Pages Subpath Compatibility):
   - NEVER use leading slashes "/" for local files (use href="style.css", src="app.js", fetch("./data.json") — NEVER "/style.css", "/app.js", or "/data.json").
3. KEEP CODE CONCISE (~15-22KB total): Write clean, modular, non-bloated CSS and JS (avoid redundant comments or repetitive CSS rules) so the response completes fast without truncation.
4. Output each file clearly labeled with its filename followed by a fenced code block, OR wrapped in <file path="filename">...</file> tags.
${dataInstruction}
5. "index.html": Semantic HTML5 structure matching the language of the issue (use dir="rtl" lang="he" if the issue/UI is in Hebrew, or dir="ltr" lang="en" if in English), importing clean Google Fonts (e.g., "Rubik" / "Inter"), and linking style.css and app.js (with defer). Ensure the initial landing screen is visible immediately in HTML/CSS (display: flex/block, opacity: 1) without requiring async JS just to unhide it.
6. "style.css": Modern dark mobile-first portrait responsive UI (100dvh, zero horizontal overflow, safe-area insets, large touch targets, smooth transitions). Ensure full-screen HUD wrappers use pointer-events: none (with pointer-events: auto on interactive buttons/controls), and hidden overlays use display: none so they never block taps.
7. "app.js": Complete application/game logic, non-blocking requestAnimationFrame loop (NEVER use synchronous while loops that freeze the browser), support both PointerEvents and TouchEvents for mobile drag/joystick controls if present, state management, and UI handlers. Wrap fetch('./data.json') in try/catch with built-in fallback data so initialization never stalls.
8. Every single <button> and interactive control across ALL screens MUST have a valid, defined function or event listener — zero dead or frozen controls.
9. STRING & JSON SAFETY (CRITICAL):
   - In ".json" files: ALWAYS wrap keys and string values in double quotes ("), and escape internal double quotes properly.
   - In ".js" files: Prefer backticks (\`...\`) for multi-word or localized strings, or escape internal quotes properly.
10. Never use blocking browser dialogs like alert(), confirm(), or prompt().`;

let liveModels = [];
try {
  const modelsRes = await fetch(`${NVIDIA_BASE}/models`, { headers: { "Authorization": `Bearer ${apiKey}` }
  });
  if (modelsRes.ok) {
    const modelsData = await modelsRes.json();
    const allIds = (modelsData.data || []).map(m => m.id);
    liveModels = allIds.filter(id =>
      !/(embed|rerank|guard|safety|parse|ocr|vision|reward|riva|translate|asr|tts|audio|image|clip|dino|pii|detector|calibration|4b|8b|12b|small)/i.test(id)
    );
  }
} catch (e) {
  console.log("Could not fetch live models list:", e.message);
}

const standardPreferred = [
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "mistralai/mistral-large-4-1t-a52b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "minimaxai/minimax-m3.1-flash",
  "z-ai/glm-5.3-flash"
];

const fastPreferred = [
  "minimaxai/minimax-m3.1-flash",
  "z-ai/glm-5.3-flash",
  "mistralai/mistral-large-4-1t-a52b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia/nemotron-3-ultra-550b-a55b"
];

const preferred = isFastMode ? fastPreferred : standardPreferred;
const candidateModels = [...new Set([...preferred, ...liveModels])].slice(0, 8);
console.log("Candidate models:", candidateModels.join(", "));

function extractFilesFromOutput(rawText) {
  const cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const files = {};
  const fence = '`' + '`' + '`';

  const xmlRegex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  let match;
  while ((match = xmlRegex.exec(cleaned)) !== null) {
    const fp = match[1].trim();
    const content = match[2].replace(/^```[a-z]*\s*/i, "").replace(/```\s*$/i, "").trim();
    if (content) files[fp] = content;
  }
  if (Object.keys(files).length > 0) return files;

  const namedBlockRegex = /(?:^|\n)[^\n`]*?\b([a-zA-Z0-9_./-]+\.(?:html|css|js|mjs|json|svg))\b[^\n`]*\n+```[a-zA-Z]*\s*\n([\s\S]*?)```/gi;
  while ((match = namedBlockRegex.exec(cleaned)) !== null) {
    const fp = match[1].trim();
    const content = match[2].trim();
    if (content) files[fp] = content;
  }

  const lastFenceIdx = cleaned.lastIndexOf(fence);
  if (lastFenceIdx !== -1) {
    const tail = cleaned.slice(lastFenceIdx);
    if (!tail.slice(3).includes(fence)) {
      const headerBeforeFence = cleaned.slice(0, lastFenceIdx).split('\n').slice(-3).join('\n');
      const fileHeaderMatch = headerBeforeFence.match(/\b([a-zA-Z0-9_./-]+\.(?:html|css|js|mjs|json|svg))\b/i);
      if (fileHeaderMatch) {
        const fp = fileHeaderMatch[1].trim();
        const content = tail.replace(/^```[a-zA-Z]*\s*\n?/, '').trim();
        if (content && !files[fp]) {
          console.log(`⚠️ Truncated block detected for ${fp} (${content.length} chars) — will request completion`);
          files.__truncatedFile = fp;
        }
      }
    }
  }
  if (Object.keys(files).length > 0 || files.__truncatedFile) return files;

  const langMap = { html: 'index.html', css: 'style.css', js: 'app.js', javascript: 'app.js', json: 'data.json', svg: 'graphic.svg' };
  const genericBlockRegex = /```(html|css|javascript|js|json|svg)\s*\n([\s\S]*?)```/gi;
  while ((match = genericBlockRegex.exec(cleaned)) !== null) {
    const lang = match[1].toLowerCase();
    const targetFile = langMap[lang];
    const content = match[2].trim();
    if (targetFile && content) files[targetFile] = content;
  }
  if (Object.keys(files).length > 0) return files;

  throw new Error(`Could not extract files (len=${cleaned.length}). Preview: ${cleaned.slice(0, 150).replace(/\n/g, ' ')}`);
}

async function generateFiles(promptText) {
  for (const model of candidateModels) {
    console.log(`\n🚀 Trying model (Live Stream): ${model}...`);
    const controller = new AbortController();
    let idleTimer = setTimeout(() => controller.abort(new Error("Stalled for 45s")), 45000);
    const resetIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(new Error("Stalled for 45s")), 45000);
    };

    try {
      const response = await fetch(`${NVIDIA_BASE}/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: promptText }],
          temperature: 0.2,
          max_tokens: shouldModifyData ? 32768 : 16384,
          stream: true
        })
      });

      if (!response.ok) {
        clearTimeout(idleTimer);
        console.log(`🔴 Model ${model} HTTP ${response.status}, skipping...`);
        continue;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";
      let fullThinking = "";
      let fullContent = "";
      let thinkingPrintBuffer = "";
      let startedCoding = false;
      let charCount = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdleTimer();

        sseBuffer += decoder.decode(value, { stream: true });
        const lines = sseBuffer.split("\n");
        sseBuffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === "[DONE]") continue;

          try {
            const json = JSON.parse(payload);
            const delta = json.choices?.[0]?.delta || {};

            if (delta.reasoning_content) {
              fullThinking += delta.reasoning_content;
              thinkingPrintBuffer += delta.reasoning_content;
              if (thinkingPrintBuffer.includes("\n") || thinkingPrintBuffer.length >= 140) {
                console.log(`💭 ${thinkingPrintBuffer.replace(/\n+/g, " ").trim()}`);
                thinkingPrintBuffer = "";
              }
            }

            if (delta.content) {
              if (!startedCoding) {
                if (thinkingPrintBuffer.trim()) {
                  console.log(`💭 ${thinkingPrintBuffer.replace(/\n+/g, " ").trim()}`);
                  thinkingPrintBuffer = "";
                }
                console.log(`✍️ Model finished thinking and started writing code...`);
                startedCoding = true;
              }
              fullContent += delta.content;
              charCount += delta.content.length;
              if (charCount % 3000 < delta.content.length) {
                console.log(`   ...generated ${charCount} chars of code so far`);
              }
            }
          } catch (_) {}
        }
      }

      clearTimeout(idleTimer);
      if (thinkingPrintBuffer.trim()) {
        console.log(`💭 ${thinkingPrintBuffer.replace(/\n+/g, " ").trim()}`);
      }

      const combinedOutput = fullContent.trim() ? fullContent : fullThinking;

      if (combinedOutput.trim()) {
        const parsed = extractFilesFromOutput(combinedOutput);
        const extractedNames = Object.keys(parsed).filter(k => k !== '__truncatedFile');
        console.log(`✅ Extracted files [${extractedNames.join(', ')}] from: ${model}`);
        return parsed;
      } else {
        console.log(`🟡 Model ${model} closed stream with 0 characters, trying next...`);
      }
    } catch (err) {
      clearTimeout(idleTimer);
      console.log(`🔴 Model ${model} failed: ${err.message}`);
    }
  }
  throw new Error("No working model produced extractable files.");
}

// שרת המדמה בדיוק את GitHub Pages תחת תיקיית משנה (/app-preview/)
function startLocalServer(port = 4173) {
  const mime = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.svg': 'image/svg+xml'
  };
  const server = http.createServer((req, res) => {
    const cleanUrl = req.url.split('?')[0];
    if (!cleanUrl.startsWith(SUBPATH_PREFIX)) {
      res.writeHead(404);
      return res.end(`404 Root Path Access Denied (Use relative path instead of ${cleanUrl})`);
    }
    const rel = cleanUrl.slice(SUBPATH_PREFIX.length).replace(/^\//, '') || 'index.html';
    const safePath = path.resolve(ROOT_DIR, rel);
    if (!safePath.startsWith(ROOT_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(safePath);
    res.writeHead(200, { 'Content-Type': `${mime[ext] || 'text/plain'}; charset=utf-8` });
    fs.createReadStream(safePath).pipe(res);
  });
  return new Promise(resolve => server.listen(port, () => resolve(server)));
}

async function fillVisibleInputs(page) {
  const visibleInputs = page.locator('input:visible:not([disabled])');
  const inputCount = await visibleInputs.count();
  for (let k = 0; k < inputCount; k++) {
    const inp = visibleInputs.nth(k);
    const type = (await inp.getAttribute('type')) || 'text';
    if (['text', 'search', ''].includes(type)) {
      const val = await inp.inputValue();
      if (!val.trim()) {
        await inp.fill(`User ${k + 1}`);
      }
    }
  }
}

async function verifyDynamicInteractions(page, contextLabel, checkLayoutAndErrors, isInitialScreen = false) {
  const frameStats = await Promise.race([
    page.evaluate(() => new Promise(resolve => {
      let frames = 0;
      const start = performance.now();
      function tick(now) {
        frames++;
        if (now - start >= 450) {
          resolve({ frames, hasCanvas: document.querySelectorAll('canvas').length > 0 });
        } else {
          requestAnimationFrame(tick);
        }
      }
      requestAnimationFrame(tick);
    })),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Browser main thread froze during ${contextLabel}`)), 2500))
  ]);

  if (frameStats.hasCanvas && frameStats.frames < 4) {
    throw new Error(`Game loop frozen in ${contextLabel}: Only ${frameStats.frames} animation frames rendered in 450ms.`);
  }

  if (isInitialScreen) return;

  // אם שכבת פתיחה (overlay) עדיין פתוחה מעל המשחק (למשל אחרי לחיצה על כפתור השתקה), אל תבדוק ג'ויסטיק ברקע
  const hasBlockingStartOverlay = await page.evaluate(() => {
    const overlay = document.querySelector('#start-overlay, [id*="start" i][class*="overlay" i], .modal:not([style*="display: none"])');
    if (!overlay) return false;
    const style = window.getComputedStyle(overlay);
    const rect = overlay.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity) > 0.1 && rect.width > 100 && rect.height > 100;
  });
  if (hasBlockingStartOverlay) return;

  const sliders = page.locator('input[type="range"]:visible:not([disabled])');
  const sliderCount = await sliders.count();
  for (let s = 0; s < sliderCount; s++) {
    const slider = sliders.nth(s);
    const box = await slider.boundingBox();
    if (box && box.width > 10) {
      const beforeVal = await slider.inputValue();
      await page.mouse.click(box.x + box.width * 0.8, box.y + box.height / 2);
      await page.waitForTimeout(100);
      const afterVal = await slider.inputValue();
      console.log(`    🎚️ Tested range slider #${s + 1}: ${beforeVal} -> ${afterVal}`);
      await checkLayoutAndErrors(`${contextLabel} (slider #${s + 1})`);
    }
  }

  const interactiveZones = page.locator('[id*="joystick" i]:visible, [class*="joystick" i]:visible, [id*="stick" i]:visible, [class*="stick" i]:visible, canvas:visible');
  const zoneCount = await interactiveZones.count();

  for (let z = 0; z < Math.min(zoneCount, 4); z++) {
    const zone = interactiveZones.nth(z);
    const box = await zone.boundingBox();
    if (!box || box.width < 20 || box.height < 20) continue;

    const zoneLabel = await zone.evaluate(el => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/)[0] : ''}`);
    if (/knob|thumb|handle/i.test(zoneLabel)) continue;

    const isExplicitJoystick = /joystick|thumbstick|stick/i.test(zoneLabel);
    if (!isExplicitJoystick && !expectsJoystick) continue;

    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const dx = Math.min(45, box.width * 0.35);
    const dy = Math.min(45, box.height * 0.35);

    const beforeState = await page.evaluate(() => ({
      text: document.body.innerText,
      rects: [...document.querySelectorAll('[id*="joystick" i] *, [class*="joystick" i] *')].map(el => {
        const r = el.getBoundingClientRect();
        return `${Math.round(r.x)},${Math.round(r.y)}`;
      }).join(';')
    }));

    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + dx, cy - dy, { steps: 8 });
    await page.waitForTimeout(350);

    const midState = await page.evaluate(() => ({
      text: document.body.innerText,
      rects: [...document.querySelectorAll('[id*="joystick" i] *, [class*="joystick" i] *')].map(el => {
        const r = el.getBoundingClientRect();
        return `${Math.round(r.x)},${Math.round(r.y)}`;
      }).join(';')
    }));

    await page.mouse.up();
    await page.waitForTimeout(150);

    const uiResponded = beforeState.text !== midState.text || beforeState.rects !== midState.rects;
    console.log(`    🕹️ Touch-dragged "${zoneLabel}" (${Math.round(box.width)}x${Math.round(box.height)}) -> Responded: ${uiResponded}`);

    if (isExplicitJoystick && !uiResponded) {
      throw new Error(`Dead Joystick "${zoneLabel}" in ${contextLabel}: Dragging at (${Math.round(cx)},${Math.round(cy)}) did not move the inner knob (${beforeState.rects} vs ${midState.rects}) or update HUD. Check z-index, pointer-events, and ensure index.html + app.js IDs match.`);
    }

    await checkLayoutAndErrors(`${contextLabel} (drag ${zoneLabel})`);
  }
}

async function verifyAllScreensAndButtons() {
  for (const requiredFile of CORE_FILES) {
    if (!fs.existsSync(requiredFile)) {
      throw new Error(`Missing required core file: ${requiredFile}`);
    }
  }

  const html = fs.readFileSync('index.html', 'utf8');
  if (!html.includes('</html>')) {
    throw new Error('Truncated index.html: missing closing </html> tag.');
  }

  // חסימת נתיבים עם לוכסן מוביל שנשברים ב-GitHub Pages
  if (/(?:href|src)\s*=\s*["']\/(?:style\.css|app\.js|data\.json)/i.test(html)) {
    throw new Error('GitHub Pages subpath bug in index.html: Found leading slash in local asset path (e.g. "/style.css" or "/app.js"). Use relative paths without "/" instead.');
  }

  const rootEntries = fs.readdirSync(ROOT_DIR, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (!entry.isFile() || BLOCKED_ROOT_FILES.has(entry.name.toLowerCase())) continue;

    if (/\.json$/i.test(entry.name)) {
      try {
        JSON.parse(fs.readFileSync(entry.name, 'utf8'));
      } catch (e) {
        throw new Error(`Invalid JSON syntax in ${entry.name}: ${e.message}`);
      }
    }

    if (/\.js$/i.test(entry.name)) {
      const jsSource = fs.readFileSync(entry.name, 'utf8');
      if (/fetch\s*\(\s*['"`]\/data\.json['"`]/i.test(jsSource)) {
        throw new Error(`GitHub Pages subpath bug in ${entry.name}: fetch('/data.json') uses a leading slash. Use fetch('./data.json') instead.`);
      }
      const isModule = /\b(import|export)\b/.test(jsSource);
      try {
        if (isModule) {
          execFileSync(process.execPath, ['--check', '--input-type=module'], {
            input: jsSource,
            stdio: ['pipe', 'pipe', 'pipe']
          });
        } else {
          execFileSync(process.execPath, ['--check', entry.name], { stdio: 'pipe' });
        }
      } catch (e) {
        const stderr = e.stderr ? e.stderr.toString().trim() : e.message;
        throw new Error(`JavaScript syntax error in ${entry.name}:\n${stderr}`);
      }
    }
  }

  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  scripts.forEach((m, idx) => {
    new vm.Script(m[1], { filename: `inline-script-${idx}.js` });
  });

  const server = await startLocalServer(4173);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(`PageError: ${err.message}`));
    page.on('requestfailed', req => errors.push(`FailedRequest: ${req.url()}`));
    page.on('response', res => {
      if (res.url().startsWith('http://localhost:4173') && res.status() >= 400) {
        errors.push(`HTTP ${res.status()} on ${res.url()}`);
      }
    });
    page.on('dialog', async dialog => {
      errors.push(`Blocking dialog used: ${dialog.message()}`);
      await dialog.dismiss();
    });

    await page.goto(LOCAL_BASE, { waitUntil: 'networkidle' });
    await page.waitForTimeout(300);

    // אבחון מפורט למניעת מסך שחור/ריק בעת העלייה
    const screenHealth = await page.evaluate(() => {
      const textLen = (document.body.innerText || '').trim().length;
      const childrenSummary = [...document.body.children]
        .filter(el => el.tagName !== 'SCRIPT')
        .map(el => {
          const s = window.getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}(display:${s.display},vis:${s.visibility},op:${s.opacity},h:${Math.round(r.height)})`;
        })
        .join(', ');
      const visibleElements = [...document.querySelectorAll('body *')].filter(el => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity) > 0.05 && rect.width > 10 && rect.height > 10;
      });
      return { textLen, visibleCount: visibleElements.length, childrenSummary };
    });

    if (screenHealth.textLen < 5 && screenHealth.visibleCount < 2) {
      throw new Error(`Blank/Black Screen Bug: Initial page has no visible UI (visibleCount=${screenHealth.visibleCount}, textLen=${screenHealth.textLen}). Top-level body children states: [${screenHealth.childrenSummary}]. Fix CSS/HTML so the initial screen has display:flex/block and opacity:1 immediately.`);
    }

    const missingHandlers = await page.evaluate(() => {
      const missing = [];
      document.querySelectorAll('[onclick]').forEach(el => {
        const code = el.getAttribute('onclick') || '';
        const fnMatch = code.match(/^([a-zA-Z0-9_$]+)\s*\(/);
        if (fnMatch && typeof window[fnMatch[1]] !== 'function') {
          missing.push(`Button "${el.innerText.trim()}" calls undefined function ${fnMatch[1]}()`);
        }
      });
      return missing;
    });
    if (missingHandlers.length > 0) {
      throw new Error('Broken onclick handlers: ' + missingHandlers.join(' | '));
    }

    const checkLayoutAndErrors = async (contextLabel) => {
      const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
      if (hasOverflow) {
        throw new Error(`Mobile layout bug (${contextLabel}): Horizontal overflow detected on iPhone portrait screen (390px).`);
      }
      if (errors.length > 0) {
        throw new Error(`Runtime errors (${contextLabel}): ` + errors.join(' | '));
      }
    };

    await checkLayoutAndErrors('initial screen');
    await verifyDynamicInteractions(page, 'initial screen', checkLayoutAndErrors, true);

    const btnSelector = 'button:visible:not([disabled]), [role="button"]:visible:not([aria-disabled="true"]), .mode-card:visible, .card:visible, [data-card]:visible, .tile:visible';

    const initialCount = await page.locator(btnSelector).count();
    const maxBranches = Math.min(initialCount, 12);
    console.log(`🔍 Detected ${initialCount} interactive controls on start screen. Exploring up to ${maxBranches} branches...`);

    const globalTestedTransitions = new Set();

    for (let branchIdx = 0; branchIdx < maxBranches; branchIdx++) {
      await page.goto(LOCAL_BASE, { waitUntil: 'networkidle' });
      await fillVisibleInputs(page);

      const entryBtns = page.locator(btnSelector);
      if (branchIdx >= await entryBtns.count()) break;

      const entryBtn = entryBtns.nth(branchIdx);
      const entryInfo = await entryBtn.evaluate((el, idx) => ({
        sig: `${el.tagName}|${el.id}|${el.className}|${el.innerText.trim()}|${idx}`,
        text: el.innerText.trim()
      }), branchIdx);

      console.log(`  ➡️ Branch ${branchIdx + 1}/${maxBranches}: Clicking "${entryInfo.text || entryInfo.sig}"`);

      const beforeEntryDOM = await page.innerHTML('body');
      await entryBtn.click({ timeout: 2500 });
      await page.waitForTimeout(350);
      const afterEntryDOM = await page.innerHTML('body');

      if (/הבא|המשך|התחל|שחק|next|start|play/i.test(entryInfo.text) && beforeEntryDOM === afterEntryDOM) {
        throw new Error(`Dead Entry Button: Clicking "${entryInfo.text}" did not change the screen.`);
      }
      await checkLayoutAndErrors(`branch ${branchIdx + 1} entry`);
      await verifyDynamicInteractions(page, `branch ${branchIdx + 1} (${entryInfo.text})`, checkLayoutAndErrors, false);

      const branchClicked = new Set([entryInfo.sig]);
      for (let step = 0; step < 20; step++) {
        await fillVisibleInputs(page);

        const visibleButtons = page.locator(btnSelector);
        const count = await visibleButtons.count();
        if (count === 0) break;

        let targetBtn = null;
        let targetInfo = null;
        for (let i = 0; i < count; i++) {
          const candidate = visibleButtons.nth(i);
          const info = await candidate.evaluate((el, idx) => ({
            sig: `${el.tagName}|${el.id}|${el.className}|${el.innerText.trim()}|${idx}`,
            text: el.innerText.trim()
          }), i);

          if (step < 4 && /חזור|ביטול|סגור|back|close|cancel/i.test(info.text)) {
            continue;
          }

          const transitionKey = `${branchIdx}:${info.sig}`;
          if (!branchClicked.has(info.sig) && !globalTestedTransitions.has(transitionKey)) {
            targetBtn = candidate;
            targetInfo = info;
            branchClicked.add(info.sig);
            globalTestedTransitions.add(transitionKey);
            break;
          }
        }
        if (!targetBtn) break;

        const beforeDOM = await page.innerHTML('body');
        await targetBtn.click({ timeout: 2500 });
        await page.waitForTimeout(350);
        const afterDOM = await page.innerHTML('body');

        if (/הבא|המשך|התחל|שחק|next|start|play/i.test(targetInfo.text) && beforeDOM === afterDOM) {
          throw new Error(`Dead Navigation Button in branch "${entryInfo.text}": Clicking "${targetInfo.text}" did not advance the screen or update the UI.`);
        }

        await checkLayoutAndErrors(`branch "${entryInfo.text}" -> "${targetInfo.text}"`);
        await verifyDynamicInteractions(page, `branch "${entryInfo.text}" -> "${targetInfo.text}"`, checkLayoutAndErrors, false);
      }
    }

    const dynamicMissing = await page.evaluate(() => {
      const missing = [];
      document.querySelectorAll('[onclick]').forEach(el => {
        const code = el.getAttribute('onclick') || '';
        const fnMatch = code.match(/^([a-zA-Z0-9_$]+)\s*\(/);
        if (fnMatch && typeof window[fnMatch[1]] !== 'function') {
          missing.push(`Dynamic button "${el.innerText.trim()}" calls undefined ${fnMatch[1]}()`);
        }
      });
      return missing;
    });
    if (dynamicMissing.length > 0) {
      throw new Error(dynamicMissing.join(' | '));
    }
  } finally {
    await browser.close();
    server.close();
  }
}

let currentPrompt = basePrompt;
let success = false;

for (let attempt = 1; attempt <= 3; attempt++) {
  console.log(`\n--- Attempt ${attempt} of 3 ---`);
  const filesMap = await generateFiles(currentPrompt);
  const truncatedFile = filesMap.__truncatedFile || null;
  delete filesMap.__truncatedFile;

  const validExtracted = {};
  for (const [rawPath, content] of Object.entries(filesMap)) {
    const normalizedPath = rawPath.replace(/^\.\/+/, '').trim();
    if (!isAllowedFile(normalizedPath)) {
      console.warn(`⚠️ Skipping unauthorized or nested file path from model: ${rawPath}`);
      continue;
    }
    if (normalizedPath === 'data.json' && !shouldModifyData) {
      console.log(`🛡️ Preserving existing data.json (skipping unnecessary rewrite)`);
      continue;
    }
    const targetPath = path.resolve(ROOT_DIR, normalizedPath);
    if (!targetPath.startsWith(ROOT_DIR)) {
      throw new Error(`Security violation: Path traversal attempt detected (${rawPath})`);
    }
    validExtracted[normalizedPath] = content;
  }

  for (const [fileName, content] of Object.entries(validExtracted)) {
    const targetPath = path.resolve(ROOT_DIR, fileName);
    fs.writeFileSync(targetPath, content, 'utf8');
    console.log(`Wrote ${fileName} (${content.length} bytes)`);
  }

  try {
    if (truncatedFile) {
      throw new Error(`File "${truncatedFile}" was truncated due to output token limit.`);
    }
    await verifyAllScreensAndButtons();
    console.log("✅ 100% Multi-Branch E2E iPhone portrait & interaction verification passed!");
    success = true;
    break;
  } catch (err) {
    console.error(`❌ Attempt ${attempt} failed verification: ${err.message}`);
    if (attempt < 3) {
      const missingCore = [...CORE_FILES].filter(f => !fs.existsSync(f));
      if (truncatedFile && !missingCore.includes(truncatedFile)) {
        missingCore.push(truncatedFile);
      }
      if (missingCore.length > 0) {
        currentPrompt = `Your previous response ran out of tokens and omitted or truncated these file(s): ${missingCore.join(', ')}.\n\nOriginal request:\nTitle: ${title}\n${body}\n\nIMPORTANT: Output ONLY [${missingCore.join(', ')}] right now, completely and concisely, with filenames and fenced code blocks. Do NOT rewrite any already-saved files.`;
      } else {
        const latestFiles = Object.entries(getRepoFiles())
          .filter(([f]) => !(f === 'data.json' && !shouldModifyData))
          .map(([f, c]) => `### ${f}\n\`\`\`\n${c}\n\`\`\``)
          .join('\n\n');
        currentPrompt = `Your previous output failed automated multi-branch E2E iPhone portrait browser and interaction testing with this exact error:\n${err.message}\n\nCurrent files:\n${latestFiles}\n\nFix this bug completely across all files (and complete any truncated file) and output ONLY the updated files with their filenames and fenced code blocks.`;
      }
    }
  }
}

if (!success) {
  console.error("Failed to generate verified working code after 3 attempts.");
  process.exit(1);
}

/* eslint-disable no-undef */
/**
 * aiBudgetGuard.test.js — owner decision 2026-12-20 (Yaron Drilevich):
 * ONE AI budget for all EC business systems ($40/month, enforced by the
 * website's shared spend ledger). The CRM has no AI functionality, and none
 * may be added — no AI provider SDK, API call, key or dependency — without
 * the owner's explicit approval AND booking the same shared budget
 * (see the website repository: server/lib/ai-ledger.js).
 *
 * This test fails CI on any AI SDK import/require, any AI provider API host,
 * any AI provider key name, any AI SDK dependency (backend or frontend), and
 * any workflow reading an AI key. Comment lines are ignored (the codebase
 * mentions "Claude" in comments about who drafted text).
 *
 * Test-only file: test/ is outside every Railway service's watch paths, so
 * adding it deploys and restarts nothing.
 */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCAN = ['server.js', 'reminderWorker.js', 'reminderWatchdog.js', 'productionWatchdog.js', 'routes', 'lib', 'db', 'scripts', 'api', 'crm-frontend/src', 'src', '.github/workflows'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);
const EXT = /\.(c?js|mjs|jsx|ts|tsx|ya?ml|toml)$/;

const CALL = /from\s+['"](@anthropic-ai\/sdk|openai|@google\/generative-ai|@google\/genai|@google-cloud\/vertexai|@mistralai\/[\w-]+|cohere-ai|replicate|groq-sdk|@aws-sdk\/client-bedrock[\w-]*|ai|@ai-sdk\/[\w-]+|langchain|@langchain\/[\w-]+|ollama)['"]|require\(\s*['"](@anthropic-ai\/sdk|openai|@google\/generative-ai|@google\/genai|@google-cloud\/vertexai|cohere-ai|replicate|groq-sdk|ai|langchain|ollama)['"]\s*\)|https:\/\/(api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com|[\w.-]*aiplatform\.googleapis\.com|api\.mistral\.ai|api\.cohere\.(ai|com)|api\.replicate\.com|api\.groq\.com|bedrock-runtime\.[\w.-]+|openrouter\.ai|api\.together\.xyz|api\.perplexity\.ai)/;
const KEY = /\b(ANTHROPIC_API_KEY|GROWTH_ANTHROPIC_API_KEY|OPENAI_API_KEY|GOOGLE_API_KEY|GEMINI_API_KEY|MISTRAL_API_KEY|COHERE_API_KEY|REPLICATE_API_TOKEN|GROQ_API_KEY|OPENROUTER_API_KEY|PERPLEXITY_API_KEY|TOGETHER_API_KEY|AWS_BEDROCK\w*)\b/;
const DEP = /anthropic|openai|generative-ai|genai|vertexai|mistral|cohere|replicate|groq|bedrock|^ai$|@ai-sdk|langchain|ollama|openrouter|together-ai/i;

function walk(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  const st = fs.statSync(abs);
  if (st.isFile()) return EXT.test(rel) ? [rel] : [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((d) => (d.isDirectory() && SKIP_DIRS.has(d.name) ? [] : walk(path.join(rel, d.name))));
}
const code = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/^\s*(\/\/|#|\*|\/\*).*$/gm, '');
const files = SCAN.flatMap(walk);

test('the CRM calls no AI API and imports no AI SDK (owner approval + shared $40 budget required first)', () => {
  assert.ok(files.length > 50, `scanned only ${files.length} files — the scan paths are wrong`);
  const hits = files.filter((f) => CALL.test(code(f)));
  assert.deepStrictEqual(hits, [], `AI usage found: ${hits.join(', ')}`);
});

test('no AI provider key is read anywhere in the CRM', () => {
  const hits = files.filter((f) => KEY.test(code(f)));
  assert.deepStrictEqual(hits, [], `AI key referenced in: ${hits.join(', ')}`);
});

test('no AI SDK dependency in the backend or the frontend', () => {
  for (const f of ['package.json', 'crm-frontend/package.json']) {
    if (!fs.existsSync(path.join(ROOT, f))) continue;
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    const ai = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((d) => DEP.test(d));
    assert.deepStrictEqual(ai, [], `${f} has AI dependencies: ${ai.join(', ')}`);
  }
});

test('the guard recognises AI usage (self-test)', () => {
  for (const s of ["const OpenAI = require('openai');", "import Anthropic from '@anthropic-ai/sdk';", "fetch('https://api.openai.com/v1/responses')", "import { generateText } from 'ai';"]) assert.ok(CALL.test(s), s);
  assert.ok(KEY.test('process.env.ANTHROPIC_API_KEY'));
  assert.ok(DEP.test('@anthropic-ai/sdk') && DEP.test('ai') && !DEP.test('axios') && !DEP.test('date-fns'));
});

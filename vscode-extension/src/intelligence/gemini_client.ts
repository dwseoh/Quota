import { GoogleGenerativeAI } from '@google/generative-ai';
import * as dotenv from 'dotenv';
import * as path from 'path';

// the extension host's working directory depends on how the editor was started
const ENV_FILE = path.join(__dirname, '../../.env');

let genAI: GoogleGenerativeAI | null = null;
let warnedAboutKey = false;

export function initializeGemini(apiKey?: string): void {
  if (!apiKey) {
    dotenv.config({ path: ENV_FILE });
  }
  const key = apiKey || process.env.GEMINI_API_KEY;
  if (!key) {
    return;
  }
  genAI = new GoogleGenerativeAI(key);
}

export function warnIfGeminiKeyMissing(showWarning: (message: string) => void): void {
  if (genAI || warnedAboutKey) {
    return;
  }
  warnedAboutKey = true;
  showWarning(`Quota: AI classification is on, but there is no Gemini key. Add GEMINI_API_KEY to ${ENV_FILE} and reload the window.`);
}

export function getGenAI(): GoogleGenerativeAI | null {
  return genAI;
}

/**
 * barrel — ai client + classification api (import from here for stable paths)
 */

export { createAskAi, type AskAi } from './intelligence/ai_client';
export {
  classifyQuick,
  classifyWithAi,
  detectProvidersQuick,
  extractApiPatterns,
} from './intelligence/classification';

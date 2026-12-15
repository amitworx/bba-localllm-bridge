// Model-specific advice shown in Manage Models and the model tooltip, based on
// what discovery learned: context, tool support, vision and the model id.
// Heuristics only; no network. No `vscode` imports: unit tested.

export interface ModelFacts {
  modelId: string;
  /** Context the server will actually use. */
  numCtx: number;
  /** Context the model was trained for, if known. */
  trainedContext: number | undefined;
  toolCalling: boolean;
  vision: boolean;
}

/** Agent mode sends tool schemas, instructions and file contents; below this it runs out quickly. */
export const AGENT_MIN_CONTEXT = 16384;
export const AGENT_GOOD_CONTEXT = 32768;
const SMALL_MODEL_BILLIONS = 4;

/** Parameter count in billions from ids like "qwen3.5-9b", "Coder-1.5B", "llama3.1:8b", "gemma-4-e4b". */
export function modelSizeBillions(modelId: string): number | undefined {
  const id = modelId.toLowerCase();
  // Mixture-of-experts ids ("35b-a3b") name the total size first.
  const match = /(?:^|[-_:./\s])e?(\d+(?:\.\d+)?)b(?=$|[-_:./\s])/.exec(id);
  return match ? Number(match[1]) : undefined;
}

export function recommendationsFor(facts: ModelFacts): { warnings: string[]; notes: string[] } {
  const warnings: string[] = [];
  const notes: string[] = [];
  const id = facts.modelId.toLowerCase();

  if (!facts.toolCalling) {
    warnings.push('No native tool calling was detected: use it in Ask mode, or pick a tool-trained model for Agent mode.');
  }
  if (facts.numCtx < AGENT_MIN_CONTEXT) {
    const target = facts.trainedContext ? Math.min(facts.trainedContext, AGENT_GOOD_CONTEXT) : AGENT_GOOD_CONTEXT;
    warnings.push(
      `Context is ${facts.numCtx} tokens, which Agent mode fills quickly. Load it with ${target} or more` +
        (facts.trainedContext ? ` (the model supports ${facts.trainedContext}).` : '.')
    );
  }
  const size = modelSizeBillions(facts.modelId);
  if (size !== undefined && size < SMALL_MODEL_BILLIONS) {
    warnings.push(`At about ${size}B parameters this is a small model: expect missed or malformed tool calls in long Agent sessions. 7B or larger works better.`);
  }

  if (/reason|thinking|qwq|(^|[-_])r1([-_]|$)/.test(id)) {
    notes.push('Reasoning model: slower first output, better at planning and hard bugs than quick edits.');
  }
  if (/coder|devstral|codestral|starcoder|codegemma|code-?llama/.test(id)) {
    notes.push('Tuned for coding.');
  }
  if (facts.vision) {
    notes.push('Accepts images.');
  }
  return { warnings, notes };
}

// Extracts the `run:` scripts from a GitHub workflow so they can be shellchecked and statically
// tested. Used by tests and by `cli.js extract-scripts`; never shipped in the VSIX.
import { parse } from 'yaml';

export interface RunScript {
  job: string;
  name: string;
  script: string;
}

export function extractRunScripts(workflowYaml: string): RunScript[] {
  const workflow = parse(workflowYaml) as { jobs?: Record<string, { steps?: Array<{ name?: string; run?: string; uses?: string }> }> };
  const scripts: RunScript[] = [];
  for (const [job, definition] of Object.entries(workflow.jobs ?? {})) {
    (definition.steps ?? []).forEach((step, index) => {
      if (typeof step.run === 'string') {
        scripts.push({ job, name: step.name ?? `step ${index + 1}`, script: step.run });
      }
    });
  }
  return scripts;
}

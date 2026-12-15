import { createGenericParser } from "./generic.mjs";
import { createCodexParser } from "./codex.mjs";

const PARSERS = {
  generic: createGenericParser,
  codex: createCodexParser,
};

export const ADAPTERS = Object.keys(PARSERS);

export function createParser(kind, ctx) {
  const factory = PARSERS[kind] ?? PARSERS.generic;
  return factory(ctx);
}

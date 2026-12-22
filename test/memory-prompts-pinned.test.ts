import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// The text the memory system sends to models — compression, fact extraction from conversations, the memory.ask reader
// with its tools, and knowledge-graph extraction — is pinned as it was measured. Changing any of it changes what is
// stored and how questions are answered, so the measurements would no longer describe the code: measure again first,
// then update the hash here. A comment change does not count (the hash is taken over the text with comments removed).
// One exception was made on purpose: the compression prompt was measured in Korean and is pinned here as its English
// translation, with the output-language hint — only the output language was measured again for these two.
const PINNED: Record<string, Record<string, string>> = {
  'src/compressor.ts': {
    SYSTEM_PROMPT: 'cdbb60cf063efce8365c505be81bf24115a8aae3b88170544b3f3d395f6fe952',
    languageHint: 'e123224a48a42dfa2a628954d90372f2ec408eef3b6aad749fca6fd6b7fe5dec',
  },
  'src/fact-extract.ts': {
    SYSTEM: 'bca0f5cd7923cee81e1f261dcabff8dbee127b6b9fd6dfa75c46998a303ff2a6',
  },
  'src/memory-ask.ts': {
    READER_SYSTEM: '07d72c64423ec87addbf7e31830a7c9a50e3743ff382b3b4f35e4023836d3586',
    TOOLS: 'f74f945eadb9fa332a38a226c229c916d6229c6677d5c4daa6301072ca9c8c75',
    EVIDENCE_SYSTEM: 'ca00db3dcb1cad2c143670c26c1a10ec1ea11e6f2fccc6e90e9aa8dc5381236c',
    CALC_HINT: '7e21c644999df6a9243080f845fe788947d4d49d1afd220123d917a3bccb5661',
    FACTS_SYSTEM: '413d0e98e70ab79ae88798fb0c3896987da54c172e364cfbf9889f720b2f63ff',
    ABSTAIN_RULE: 'b9b17c0cafff16d8a1ff1f2b8c8c557bbe7fa51c09f871ef19fe05a5675fe142',
    FACTS_TOOLS: 'db6feb348c699a6969f816d7d3ed28070394c000cc714f10a0637b33f07c5669',
    CALC_TOOLS: 'a2e756901070b005d95486df457ab5ae6e2617e353fa86c329c755f63d66a4f2',
    SINGLE_SHOT_SYSTEM: '441fa8cb8c8b03eb39215ccbf2e2bd4a7164b51f9cfcaf09091ff15aa1f22d13',
  },
  'src/kg-extractor.ts': {
    SYSTEM_PROMPT: 'a42043a6be4cfed2c50a3f45ec36fd8b8d33f9126283a6c6c0e18c85b37ffe4a',
  },
};

/** Every variable declaration of a file, by name — the initializer printed without comments. */
function declarations(path: string): Map<string, string[]> {
  const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const out = new Map<string, string[]>();
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const list = out.get(n.name.text) ?? [];
      list.push(printer.printNode(ts.EmitHint.Expression, n.initializer, sf));
      out.set(n.name.text, list);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe('model-facing memory text stays as it was measured', () => {
  for (const [file, names] of Object.entries(PINNED)) {
    test(file, () => {
      const found = declarations(file);
      const changed: string[] = [];
      for (const [name, hash] of Object.entries(names)) {
        const texts = found.get(name) ?? [];
        if (texts.length !== 1) { changed.push(`${name} (declared ${texts.length} times, expected once)`); continue; }
        if (createHash('sha256').update(texts[0]!).digest('hex') !== hash) changed.push(name);
      }
      if (changed.length > 0) {
        throw new Error(`${file}: ${changed.join(', ')} changed — this text is part of the memory system as it was measured; `
          + 'measure the memory system again before changing it, then update the hash in this test.');
      }
      expect(changed).toEqual([]);
    });
  }
});

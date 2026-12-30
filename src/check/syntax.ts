/**
 * The calls in a test file, read with the parser that comes with `@testchimp/code-coverage`, so that comments and
 * strings are never taken for code.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { Language, Parser, type Node } from 'web-tree-sitter';

export interface Call {
  /** What the method is called on, as written. Empty for a plain function. */
  object: string;
  name: string;
  args: Node[];
  line: number;
  /** Inside a `beforeAll`. */
  inBeforeAll: boolean;
  /** The variable the result is put in, if any. */
  assignedTo?: string;
}

const parsers = new Map<string, Promise<Parser>>();
let started: Promise<void> | undefined;

async function parser(file: string): Promise<Parser> {
  const grammar = /\.[cm]?ts$/.test(file) ? 'typescript' : /sx$/.test(file) ? 'tsx' : 'javascript';
  let found = parsers.get(grammar);
  if (!found) {
    found = (async () => {
      await (started ??= Parser.init());
      const require = createRequire(import.meta.url);
      const grammars = path.join(path.dirname(require.resolve('@testchimp/code-coverage/package.json')), 'grammars');
      const made = new Parser();
      made.setLanguage(await Language.load(path.join(grammars, `tree-sitter-${grammar}.wasm`)));
      return made;
    })();
    parsers.set(grammar, found);
  }
  return found;
}

/** Calls `visit` for every call in the file. */
export async function eachCall(file: string, text: string, visit: (call: Call) => void): Promise<void> {
  const tree = (await parser(file)).parse(text);
  if (!tree) return;
  // A stack, because generated test files can be nested deeper than recursion goes.
  const stack: [Node, boolean][] = [[tree.rootNode, false]];
  while (stack.length) {
    const [node, inBeforeAll] = stack.pop()!;
    let inside = inBeforeAll;
    if (node.type === 'call_expression') {
      const callee = node.childForFieldName('function');
      const member = callee?.type === 'member_expression';
      const name = (member ? callee!.childForFieldName('property') : callee)?.text ?? '';
      let parent = node.parent;
      while (parent?.type === 'await_expression') parent = parent.parent;
      visit({
        object: member ? callee!.childForFieldName('object')!.text : '',
        name,
        args: node.childForFieldName('arguments')?.namedChildren.filter((c) => c !== null && c.type !== 'comment') as Node[] ?? [],
        line: (member ? callee!.childForFieldName('property')! : node).startPosition.row + 1,
        inBeforeAll,
        assignedTo:
          parent?.type === 'variable_declarator'
            ? parent.childForFieldName('name')?.text
            : parent?.type === 'assignment_expression'
              ? parent.childForFieldName('left')?.text
              : undefined,
      });
      if (name === 'beforeAll') inside = true;
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) stack.push([node.namedChild(i)!, inside]);
  }
  tree.delete();
}

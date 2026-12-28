// oxlint-disable effecttsgo/node-builtin-import -- Inspect the untransformed import graph, including TypeScript-only edges.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseSync, Visitor } from "vite";
import { expect, it } from "vite-plus/test";

it.each(["threadPopoutStore.ts", "threadPopoutTypes.ts"])(
  "%s keeps the chat component and its types behind the popout loader",
  (file) => {
    const source = NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8");
    const { errors, program } = parseSync(file, source);
    expect(errors).toEqual([]);
    const components: string[] = [];
    function check(target: unknown) {
      if (typeof target === "string" && /(?:^|\/)components\//.test(target)) {
        components.push(target);
      }
    }
    new Visitor({
      ImportDeclaration: (node) => check(node.source.value),
      ExportNamedDeclaration: (node) => check(node.source?.value),
      ExportAllDeclaration: (node) => check(node.source.value),
      TSImportType: (node) => check(node.source.value),
      ImportExpression: (node) => {
        if (node.source.type === "Literal") check(node.source.value);
      },
    }).visit(program);
    expect(components).toEqual([]);
  },
);

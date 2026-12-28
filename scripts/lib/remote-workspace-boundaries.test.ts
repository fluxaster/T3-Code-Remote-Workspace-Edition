import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import ts from "typescript-legacy";

const adapter = "orchestration-v2/Adapters/RemoteCodexAppServerClient.ts";
const consumers = [
  "serverSettings.ts",
  "remoteSync/RemoteSyncService.ts",
  "provider/RemoteSkillsCatalog.ts",
  "provider/ClaudeProvider.ts",
  "provider/CodexProvider.ts",
  "provider/Drivers/AntigravityDriver.ts",
  "provider/Drivers/ClaudeDriver.ts",
  "provider/Drivers/CodexDriver.ts",
  "orchestration-v2/Adapters/RemoteClaudeProcess.ts",
  "orchestration-v2/Adapters/RemoteAgyProcess.ts",
  "textGeneration/CodexTextGeneration.ts",
];
const remote = [
  "remote/remoteWorkspaceRuntime.ts",
  "remote/remoteWorkspaceConfig.ts",
  "remote/codexRemoteTransport.ts",
  "remote/codexProtocolLogger.ts",
  "remote/remoteExecutionPolicy.ts",
];

function dependencies(file: string, source: string) {
  const all = new Set<string>();
  const runtime = new Set<string>();
  const visit = (node: ts.Node): void => {
    const declaration = ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
    const specifier = declaration
      ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        ? node.arguments[0]
        : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
          ? node.argument.literal
          : undefined;
    if (specifier && ts.isStringLiteralLike(specifier)) {
      all.add(specifier.text);
      if (
        !ts.isImportTypeNode(node) &&
        !(ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) &&
        !(ts.isExportDeclaration(node) && node.isTypeOnly)
      )
        runtime.add(specifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS));
  return { all: Array.from(all), runtime: Array.from(runtime) };
}

it.effect(
  "all eleven remote consumers and the neutral runtime stay independent of the concrete Codex adapter",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const server = yield* path.fromFileUrl(new URL("../../apps/server/src/", import.meta.url));
      expect(new Set(consumers).size).toBe(11);
      const read = (file: string) =>
        fs
          .readFileString(path.join(server, file))
          .pipe(Effect.map((source) => dependencies(file, source)));
      for (const file of consumers) {
        const { all, runtime } = yield* read(file);
        expect(
          all.filter((name) => /(?:^|\/)RemoteCodexAppServerClient(?:\.[jt]s)?$/.test(name)),
          file,
        ).toEqual([]);
        expect(
          runtime.some((name) => name.includes("/remote/")),
          file,
        ).toBe(true);
      }

      const blocked = new Set([
        "orchestration-v2/Adapters/CodexAdapter.ts",
        "provider/CodexProvider.ts",
        "serverSettings.ts",
      ]);
      const reachable = new Set([adapter, ...remote]);
      for (const file of reachable) {
        const { runtime } = yield* read(file);
        for (const specifier of runtime) {
          if (!specifier.startsWith(".") || !specifier.endsWith(".ts")) continue;
          const dependency = path
            .relative(server, path.resolve(server, path.dirname(file), specifier))
            .replaceAll("\\", "/");
          if (dependency.startsWith("../")) continue;
          expect(blocked.has(dependency), `${file} imports ${dependency}`).toBe(false);
          expect(dependency, file).not.toBe(adapter);
          reachable.add(dependency);
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

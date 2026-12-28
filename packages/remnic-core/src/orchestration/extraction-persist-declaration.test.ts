import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const sourcePath = new URL("./extraction-persist.ts", import.meta.url);

function coordinatorMethod(sourceFile: ts.SourceFile, name: string): ts.MethodDeclaration {
  for (const statement of sourceFile.statements) {
    if (!ts.isClassDeclaration(statement) || statement.name?.text !== "ExtractionPersistCoordinator") continue;
    for (const member of statement.members) {
      if (ts.isMethodDeclaration(member) && member.name.getText(sourceFile) === name) return member;
    }
  }
  assert.fail(`ExtractionPersistCoordinator.${name} not found`);
}

function parameterSignature(sourceFile: ts.SourceFile, method: ts.MethodDeclaration): string[] {
  return method.parameters.map((p) => `${p.name.getText(sourceFile)}: ${p.type?.getText(sourceFile) ?? "<untyped>"}`);
}

test("#3395: the emitted persistExtraction declaration spells out the pass parameters", () => {
  const source = readFileSync(sourcePath, "utf8");
  const sourceFile = ts.createSourceFile("extraction-persist.ts", source, ts.ScriptTarget.ES2022, true);
  const { outputText } = ts.transpileDeclaration(source, { fileName: "extraction-persist.ts" });
  const declarationFile = ts.createSourceFile("extraction-persist.d.ts", outputText, ts.ScriptTarget.ES2022, true);

  // The private pass is emitted without a type, so the public signature must not derive from it.
  const declared = coordinatorMethod(declarationFile, "persistExtraction");
  assert.doesNotMatch(declared.getText(declarationFile), /persistExtractionPass/);

  const passParameters = parameterSignature(sourceFile, coordinatorMethod(sourceFile, "persistExtractionPass"));
  assert.equal(passParameters[0], "finalization: CommittedWriteFinalization");
  assert.deepEqual(parameterSignature(declarationFile, declared), passParameters.slice(1));
});

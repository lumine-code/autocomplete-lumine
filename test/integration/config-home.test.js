const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("fs");
const os = require("node:os");

describe("Lumine API completions in the configured home", () => {
  it("suggests the API in the real custom-home init.js editor without a package manifest", async (t) => {
    const main = (await lumine.packages.activatePackage("autocomplete-lumine")).mainModule;
    const provider = main.provideAutocomplete();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "api-init-home-control-"));
    t.mock.method(lumine, "getConfigDirPath", () => home);
    assert.notEqual(path.basename(home), ".lumine");
    const editor = await lumine.workspace.open(path.join(home, "init.js"));
    try {
      editor.setText("lumine.workspace.");
      editor.setCursorBufferPosition([0, Infinity]);

      await provider.ensureCompletions();

      const suggestions = provider.getSuggestions({
        editor,
        bufferPosition: editor.getCursorBufferPosition(),
      });

      assert.equal(Array.isArray(suggestions), true);
      assert.equal(
        suggestions?.some((item) => item.name === "open"),
        true,
      );
    } finally {
      editor.destroy();
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmdirSync(home);
    }
  });
});

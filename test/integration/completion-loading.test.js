const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function deferred() {
  let resolve;
  const promise = new Promise((accept) => (resolve = accept));
  return { promise, resolve };
}

describe("Native Lumine API completion data", () => {
  let provider, editor;
  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded("autocomplete-lumine"))
      await lumine.packages.unloadPackage("autocomplete-lumine");
    provider = (
      await lumine.packages.activatePackage("autocomplete-lumine")
    ).mainModule.provideAutocomplete();
    editor = await lumine.workspace.open(path.join(lumine.getConfigDirPath(), "init.js"));
    editor.setText("lumine.workspace.");
    editor.setCursorBufferPosition([0, Infinity]);
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("autocomplete-lumine");
    editor.destroy();
  });
  const request = (editor, signal) => ({
    editor,
    bufferPosition: editor.getCursorBufferPosition(),
    signal,
  });

  it("does not parse the large completion JSON during bootstrap", () => {
    const source = `
      const Module = require("node:module");
      const original = Module._load;
      Module._load = function(request, ...args) { return request === "lumine" ? {} : original.call(this, request, ...args); };
      const provider = require("./lib/main").provideAutocomplete();
      if (typeof provider.getSuggestions !== "function") throw new Error("Missing provider");
      console.log(JSON.stringify(Object.keys(require.cache).filter(file => file.endsWith("completions.json"))));
    `;
    const output = execFileSync(process.execPath, ["-e", source], {
      cwd: path.resolve(__dirname, "../../spec", ".."),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(output.trim()), []);
    assert.equal(provider.completionReady, false);
  });

  it("shares attributed native JSON imports and the existing CommonJS data identity", async (t) => {
    const Loader = require("../../lib/completion-loader");
    const loader = new Loader();
    const imported = t.mock.method(loader, "importClasses");
    const first = loader.load();
    assert.equal(loader.load(), first);
    assert.equal(await first, require("../../completions.json"));
    assert.equal(imported.mock.callCount(), 1);
  });

  it("shares the first useful queries and returns synchronous arrays when ready", async (t) => {
    const imported = t.mock.method(provider, "loadClasses");
    const [first, second] = await Promise.all([
      provider.getSuggestions(request(editor)),
      provider.getSuggestions(request(editor)),
    ]);
    assert.equal(
      first.some((item) => item.name === "open"),
      true,
    );
    assert.deepEqual(second, first);
    assert.equal(imported.mock.callCount(), 1);
    assert.equal(Array.isArray(provider.getSuggestions(request(editor))), true);
    assert.equal(Array.isArray(provider.getCompletions("lumine.workspace.")), true);
  });

  it("does not import for short unrelated, cancelled, or disabled requests", async (t) => {
    const imported = t.mock.method(provider, "loadClasses");
    editor.setText("lum");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.deepEqual(provider.getSuggestions(request(editor)), []);
    editor.setText("lumine.workspace.");
    editor.setCursorBufferPosition([0, Infinity]);
    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(provider.getSuggestions(request(editor, controller.signal)), []);
    await lumine.packages.deactivatePackage("autocomplete-lumine");
    assert.deepEqual(provider.getSuggestions(request(editor)), []);
    assert.equal(imported.mock.callCount(), 0);
  });

  for (const retire of ["signal", "document", "package"]) {
    it(`does not return suggestions after its ${retire} retires during import`, async (t) => {
      const classes = require("../../completions.json");
      const importing = deferred();
      t.mock.method(provider, "loadClasses", () => importing.promise);
      const controller = new AbortController();
      const pending = provider.getSuggestions(request(editor, controller.signal));
      if (retire === "signal") controller.abort();
      else if (retire === "document") editor.insertText("changed");
      else await lumine.packages.deactivatePackage("autocomplete-lumine");
      importing.resolve(classes);
      assert.deepEqual(await pending, []);
    });
  }

  it("rejects a path changed away and back before the import completes", async (t) => {
    const importing = deferred();
    t.mock.method(provider, "loadClasses", () => importing.promise);
    const pending = provider.getSuggestions(request(editor));
    const original = editor.getPath();
    editor.getBuffer().setPath(original + ".moved");
    editor.getBuffer().setPath(original);
    importing.resolve(require("../../completions.json"));
    assert.deepEqual(await pending, []);
  });

  it("rechecks package membership after an invalidation during import", async (t) => {
    const importing = deferred();
    editor.getBuffer().setPath(path.join(lumine.getConfigDirPath(), "example.js"));
    const manifest = t.mock.method(provider, "readMetadata", () => ({
      engines: { lumine: "^1.0.0" },
    }));
    t.mock.method(provider, "loadClasses", () => importing.promise);
    const pending = provider.getSuggestions(request(editor));
    manifest.mock.mockImplementation(() => null);
    provider.clearPackageDirectoryCache();
    importing.resolve(require("../../completions.json"));
    assert.deepEqual(await pending, []);
  });

  it("releases waiting callers on unload before the shared import settles", async (t) => {
    const importing = deferred();
    t.mock.method(provider, "loadClasses", () => importing.promise);
    const pending = provider.getSuggestions(request(editor));
    provider.unload();
    try {
      assert.deepEqual(
        await Promise.race([
          pending,
          new Promise((resolve) => setImmediate(() => resolve("waiting"))),
        ]),
        [],
      );
    } finally {
      importing.resolve(require("../../completions.json"));
      await pending;
    }
    assert.equal(provider.completionReady, false);
    assert.deepEqual(provider.completions, {});
  });

  it("does not report an import error for a document that retired while waiting", async (t) => {
    const importing = Promise.withResolvers();
    t.mock.method(provider, "loadClasses", () => importing.promise);
    const pending = provider.getSuggestions(request(editor));
    editor.setText("unrelated");
    importing.reject(new Error("late import failure"));
    assert.deepEqual(await pending, []);
  });

  it("retries rejected data loading while keeping synchronous legacy completion access", async (t) => {
    const nativeLoad = provider.loadClasses.bind(provider);
    const failure = new Error("temporary completion data failure");
    const imported = t.mock.method(provider, "loadClasses", async () => {
      throw failure;
    });
    await assert.rejects(provider.getSuggestions(request(editor)), (error) =>
      require("node:util").isDeepStrictEqual(error, failure),
    );
    imported.mock.mockImplementation(nativeLoad);
    assert.equal(
      (await provider.getSuggestions(request(editor))).some((item) => item.name === "open"),
      true,
    );
    assert.equal(imported.mock.callCount(), 2);
  });

  it("keeps completion data from a retired generation out of the reloaded provider", async (t) => {
    const oldProvider = provider;
    const classes = require("../../completions.json");
    const importing = deferred();
    t.mock.method(provider, "loadClasses", () => importing.promise);
    const pending = provider.getSuggestions(request(editor));
    await lumine.packages.unloadPackage("autocomplete-lumine");
    provider = (
      await lumine.packages.activatePackage("autocomplete-lumine")
    ).mainModule.provideAutocomplete();
    const current = await provider.getSuggestions(request(editor));
    importing.resolve(classes);
    assert.deepEqual(await pending, []);
    assert.notEqual(provider, oldProvider);
    assert.equal(
      current.some((item) => item.name === "open"),
      true,
    );
    assert.equal(await provider.loadClasses(), require("../../completions.json"));
    assert.notEqual(await provider.loadClasses(), classes);
  });
});

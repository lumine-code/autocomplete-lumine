const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const createProject = (prefix) => fs.mkdtempSync(path.join(lumine.getConfigDirPath(), prefix));
const completions = require("../../completions.json");

describe("Lumine API autocompletions", () => {
  let [editor, provider] = [];
  const conditionPromise = async (condition, description = "condition") => {
    const startedAt = Date.now();
    while (true) {
      if (condition()) {
        return;
      }
      if (Date.now() - startedAt > 5000) {
        throw new Error(`Timed out waiting for ${description}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  const getCompletions = function () {
    const cursor = editor.getLastCursor();
    const start = cursor.getBeginningOfCurrentWordBufferPosition();
    const end = cursor.getBufferPosition();
    const prefix = editor.getTextInRange([start, end]);
    const request = {
      editor,
      bufferPosition: end,
      scopeDescriptor: cursor.getScopeDescriptor(),
      prefix,
    };
    return provider.getSuggestions(request);
  };

  const completionNamed = (name) => getCompletions().find((completion) => completion.name === name);

  beforeEach(async () => {
    await lumine.packages.activatePackage("autocomplete-lumine");
    provider = lumine.packages
      .getActivePackage("autocomplete-lumine")
      .mainModule.provideAutocomplete();
    await provider.ensureCompletions();
    assert.ok(Object.keys(provider.completions).length > 0);
    await lumine.workspace.open("test.js");
    editor = lumine.workspace.getActiveTextEditor();
  });

  it("reads bounded context for API access near the end of a very long line", (t) => {
    editor.setText("x".repeat(100000) + " lumine.workspace.");
    t.mock.method(provider, "isEditingALuminePackageFile", () => true);
    const completions = t.mock.method(provider, "getCompletions", () => []);
    const original = editor.getTextInRange.bind(editor);
    const reads = t.mock.method(editor, "getTextInRange", ([start, end]) => {
      assert.ok(end[1] - start[1] <= 4097);
      return original([start, end]);
    });
    provider.getSuggestions({ editor, bufferPosition: editor.getBuffer().getEndPosition() });
    assert.equal(reads.mock.callCount(), 1);
    const [[start, end]] = reads.mock.calls.at(-1).arguments;
    assert.ok(end[1] - start[1] <= 128);
    globalThis.assertCalledWith(completions, "lumine.workspace.");
    const longProperty = "lumine." + "a".repeat(300);
    editor.setText("x".repeat(100_000) + " " + longProperty);
    provider.getSuggestions({ editor, bufferPosition: editor.getBuffer().getEndPosition() });
    globalThis.assertCalledWith(completions, longProperty);
    editor.setText("lumine." + "a.".repeat(3000));
    completions.mock.resetCalls();
    assert.deepEqual(
      provider.getSuggestions({ editor, bufferPosition: editor.getBuffer().getEndPosition() }),
      [],
    );
    assert.equal(completions.mock.callCount(), 0);
  });

  it("only includes completions in files that are in a Lumine package or Lumine core", () => {
    const emptyProjectPath = createProject("lumine-project-");
    lumine.project.setPaths([emptyProjectPath]);

    return lumine.workspace.open("empty.js").then(() => {
      assert.equal(provider.isInLuminePackage(emptyProjectPath), false);
      editor = lumine.workspace.getActiveTextEditor();
      editor.setText("lumine.");
      editor.setCursorBufferPosition([0, Infinity]);

      assert.equal(getCompletions(), undefined);
    });
  });

  it("includes completions in .lumine/init", () => {
    const emptyProjectPath = createProject("some-guy");
    lumine.project.setPaths([emptyProjectPath]);

    return lumine.workspace.open(".lumine/init.js").then(() => {
      assert.equal(provider.isInLuminePackage(emptyProjectPath), false);
      editor = lumine.workspace.getActiveTextEditor();
      editor.setText("lumine.");
      editor.setCursorBufferPosition([0, Infinity]);

      assert.notEqual(getCompletions(), undefined);
    });
  });

  it("does not fail when no editor path", () => {
    const emptyProjectPath = createProject("some-guy");
    lumine.project.setPaths([emptyProjectPath]);

    return lumine.workspace.open().then(() => {
      editor = lumine.workspace.getActiveTextEditor();
      editor.setText("lumine.");
      editor.setCursorBufferPosition([0, Infinity]);
      assert.equal(getCompletions(), undefined);
    });
  });

  it("ranks in the domain-expert tier, above the general-purpose providers", () => {
    // Autocomplete concatenates each provider's suggestions in provider order
    // and never re-sorts across providers, so priority alone decides position.
    // The general-purpose tier is 2; see "Ranking" in autocomplete's
    // `docs/autocomplete.provider.md` for the ladder these come from.
    assert.ok(provider.suggestionPriority > 2);
    // Below this a provider using `excludeLowerPriority` drops this one.
    assert.ok(provider.inclusionPriority > 0);
  });

  it("includes completions in a package that is not itself a project root", () => {
    // The flat workspace: the root holds one repository per directory and
    // carries no manifest of its own, so the package a file belongs to is
    // found by walking up from that file, not by inspecting the project roots.
    const workspacePath = createProject("lumine-workspace-");
    const packagePath = path.join(workspacePath, "some-package");
    fs.mkdirSync(path.join(packagePath, "lib"), { recursive: true });
    fs.writeFileSync(
      path.join(packagePath, "package.json"),
      JSON.stringify({ name: "some-package", engines: { lumine: "^1.0.0" } }),
    );
    lumine.project.setPaths([workspacePath]);

    return lumine.workspace.open(path.join(packagePath, "lib", "main.js")).then(() => {
      assert.equal(provider.isInLuminePackage(workspacePath), false);
      editor = lumine.workspace.getActiveTextEditor();
      editor.setText("lumine.");
      editor.setCursorBufferPosition([0, Infinity]);

      assert.equal(
        getCompletions().some(({ text }) => text === "workspace"),
        true,
      );
    });
  });

  describe("manifest changes", () => {
    let packagePath, manifestPath;
    const metadata = { name: "new-package", engines: { lumine: "^1.0.0" } };

    const writeManifest = (value) => fs.writeFileSync(manifestPath, JSON.stringify(value));
    const changeManifest = async (change) => {
      let changed = false;
      const subscription = lumine.project.onDidChangeFiles((events) => {
        if (events.some((event) => event.path === manifestPath)) changed = true;
      });
      try {
        change();
        await conditionPromise(() => changed, "manifest filesystem event");
      } finally {
        subscription.dispose();
      }
    };

    beforeEach(async () => {
      packagePath = createProject("lumine-manifest-");
      manifestPath = path.join(packagePath, "package.json");
      fs.mkdirSync(path.join(packagePath, "lib"));
      lumine.project.setPaths([packagePath]);
      await lumine.project.getWatcherPromise(packagePath);
      editor = await lumine.workspace.open(path.join(packagePath, "lib", "main.js"));
      editor.setText("lumine.");
      editor.setCursorBufferPosition([0, Infinity]);
    });

    it("enables completions after a missing manifest is created", async () => {
      assert.equal(getCompletions(), undefined);
      await changeManifest(() => writeManifest(metadata));
      assert.equal(
        getCompletions().some(({ text }) => text === "workspace"),
        true,
      );
    });

    it("updates both classifications when engines change", async () => {
      await changeManifest(() => writeManifest(metadata));
      assert.notEqual(getCompletions(), undefined);
      await changeManifest(() => writeManifest({ name: "new-package", engines: { node: ">=24" } }));
      assert.equal(getCompletions(), undefined);
      await changeManifest(() => writeManifest(metadata));
      assert.notEqual(getCompletions(), undefined);
    });

    it("disables completions after the manifest is deleted", async () => {
      await changeManifest(() => writeManifest(metadata));
      assert.notEqual(getCompletions(), undefined);
      await changeManifest(() => fs.unlinkSync(manifestPath));
      assert.equal(getCompletions(), undefined);
    });

    it("rereads a malformed manifest after it is repaired", async () => {
      await changeManifest(() => fs.writeFileSync(manifestPath, "{"));
      assert.equal(getCompletions(), undefined);
      await changeManifest(() => writeManifest(metadata));
      assert.notEqual(getCompletions(), undefined);
    });

    it("refreshes Lumine core classification when its name changes", async () => {
      await changeManifest(() => writeManifest({ name: "lumine" }));
      assert.notEqual(getCompletions(), undefined);
      await changeManifest(() => writeManifest({ name: "unrelated" }));
      assert.equal(getCompletions(), undefined);
    });

    it("expires cached classification for files outside project roots", (t) => {
      lumine.project.setPaths([]);
      const clock = t.mock.method(Date, "now", () => 100);
      assert.equal(getCompletions(), undefined);
      writeManifest(metadata);
      assert.equal(getCompletions(), undefined);
      clock.mock.mockImplementation(() => 1100);
      assert.notEqual(getCompletions(), undefined);
      fs.unlinkSync(manifestPath);
      clock.mock.mockImplementation(() => 2100);
      assert.equal(getCompletions(), undefined);
    });

    it("refreshes classification after project roots change", (t) => {
      t.mock.method(Date, "now", () => 100);
      assert.equal(getCompletions(), undefined);
      writeManifest(metadata);
      lumine.project.setPaths([]);
      assert.notEqual(getCompletions(), undefined);
    });

    it("rereads manifests after filesystem observation is invalidated", (t) => {
      t.mock.method(Date, "now", () => 100);
      assert.equal(getCompletions(), undefined);
      writeManifest(metadata);
      lumine.project.emitter.emit("did-invalidate-files", {
        rootPaths: [packagePath],
        reason: "watcher-reconnected",
        generation: 2,
      });
      assert.notEqual(getCompletions(), undefined);
    });

    it("reuses the cache and skips filesystem work for unrelated prefixes", (t) => {
      writeManifest(metadata);
      const clock = t.mock.method(Date, "now", () => 100);
      const read = t.mock.method(provider, "readMetadata");
      assert.notEqual(getCompletions(), undefined);
      const reads = read.mock.callCount();
      assert.ok(reads > 0);
      getCompletions();
      assert.equal(read.mock.callCount(), reads);
      clock.mock.mockImplementation(() => 2100);
      editor.setText("unrelated.");
      editor.setCursorBufferPosition([0, Infinity]);
      assert.deepEqual(getCompletions(), []);
      assert.equal(read.mock.callCount(), reads);
    });

    it("releases subscriptions and cached paths when the package unloads", async () => {
      assert.equal(getCompletions(), undefined);
      const previousProvider = provider;
      const events = ["did-change-files", "did-change-paths", "did-invalidate-files"];
      const listenerCounts = events.map((event) =>
        lumine.project.emitter.listenerCountForEventName(event),
      );
      await lumine.packages.deactivatePackage("autocomplete-lumine");
      assert.equal(previousProvider.packageDirectoryCache.size, 0);
      events.forEach((event, index) => {
        assert.equal(
          lumine.project.emitter.listenerCountForEventName(event),
          listenerCounts[index] - 1,
        );
      });
      writeManifest(metadata);
      await lumine.packages.activatePackage("autocomplete-lumine");
      provider = lumine.packages
        .getActivePackage("autocomplete-lumine")
        .mainModule.provideAutocomplete();
      assert.notEqual(getCompletions(), undefined);
    });
  });

  it("includes properties and functions on the lumine global", () => {
    editor.setText("lumine.");
    editor.setCursorBufferPosition([0, Infinity]);

    // Instance properties are sorted ahead of methods.
    assert.equal(
      getCompletions().some(({ text }) => text === "application"),
      true,
    );
    assert.equal(
      getCompletions().some(({ text }) => text === "window"),
      true,
    );
    assert.equal(
      getCompletions().some(({ text }) => text === "clipboard"),
      true,
    );

    editor.setText("var c = lumine.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.equal(
      getCompletions().some(({ text }) => text === "clipboard"),
      true,
    );

    editor.setText("lumine.c");
    editor.setCursorBufferPosition([0, Infinity]);

    const clipboard = completionNamed("clipboard");
    assert.equal(clipboard.type, "property");
    assert.equal(clipboard.leftLabel, "Clipboard");
    assert.equal(completionNamed("commands").type, "property");
    assert.equal(completionNamed("config").type, "property");

    assert.equal(completionNamed("confirm"), undefined);
  });

  it("includes methods on lumine global properties", () => {
    editor.setText("lumine.clipboard.");
    editor.setCursorBufferPosition([0, Infinity]);

    assert.ok(getCompletions().length > 0);
    assert.equal(completionNamed("read").text, "read()");
    assert.equal(completionNamed("write").snippet, "write(${1:text}, ${2:metadata})");

    editor.setText("lumine.window.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.equal(completionNamed("getId").text, "getId()");
    assert.match(completionNamed("broadcast").snippet, /^broadcast\(/);
    assert.match(completionNamed("confirm").snippet, /^confirm\(/);

    editor.setText("lumine.application.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.equal(completionNamed("getPath").snippet, "getPath(${1:name})");
    assert.equal(completionNamed("getVersion").text, "getVersion()");
    assert.match(completionNamed("openWindow").snippet, /^openWindow\(/);
    assert.equal(completionNamed("restart").text, "restart()");

    editor.setText("lumine.shell.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.match(completionNamed("openExternal").snippet, /^openExternal\(/);

    editor.setText("lumine.runtime.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.equal(
      completionNamed("whenShellEnvironmentLoaded").text,
      "whenShellEnvironmentLoaded()",
    );
  });

  it("includes dialog host factories and inherited host methods", () => {
    const workspaceNames = completions.Workspace.map(({ name }) => name);
    assert.ok(workspaceNames.includes("addInputDialog"));
    assert.ok(workspaceNames.includes("addSelectList"));

    const selectListHostNames = completions.SelectListHost.map(({ name }) => name);
    assert.ok(selectListHostNames.includes("getModel"));
    assert.ok(selectListHostNames.includes("show"));
    assert.ok(selectListHostNames.includes("showActions"));
    assert.ok(selectListHostNames.includes("destroy"));
  });

  it("includes public object methods and the callable names of tool functions", () => {
    editor.setText("lumine.tools.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.equal(completionNamed("fuzzyMatcher").type, "property");
    assert.equal(completionNamed("markdown").type, "property");
    assert.equal(completionNamed("math").type, "property");
    assert.match(completionNamed("removeDiacritics").snippet, /^removeDiacritics\(/);

    editor.setText("lumine.tools.fuzzyMatcher.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.match(completionNamed("setCandidates").snippet, /^setCandidates\(/);
    assert.match(completionNamed("score").snippet, /^score\(/);
    assert.match(completionNamed("match").snippet, /^match\(/);

    editor.setText("lumine.tools.markdown.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.match(completionNamed("render").snippet, /^render\(/);
    assert.equal(completionNamed("renderMarkdown"), undefined);
    assert.match(completionNamed("applySyntaxHighlighting").snippet, /^applySyntaxHighlighting\(/);
  });

  it("distinguishes TeX rendering from Markdown rendering", () => {
    editor.setText("lumine.tools.math.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.equal(completionNamed("render").snippet, "render(${1:tex}, ${2:options})");
    assert.equal(
      completionNamed("renderBatch").snippet,
      "renderBatch(${1:expressions}, ${2:options})",
    );
    assert.equal(
      completionNamed("renderLatexRuns").snippet,
      "renderLatexRuns(${1:source}, ${2:options})",
    );
    assert.equal(completionNamed("createElement").snippet, "createElement(${1:run}, ${2:options})");
    assert.equal(completionNamed("createSession").snippet, "createSession(${1:options})");
    assert.equal(completionNamed("warm").snippet, "warm(${1:options})");

    editor.setText("lumine.tools.markdown.");
    editor.setCursorBufferPosition([0, Infinity]);
    assert.equal(completionNamed("createMathRenderer").text, "createMathRenderer()");
    assert.equal(completionNamed("mayContainMath").snippet, "mayContainMath(${1:source})");
    assert.equal(completionNamed("getSelectionText").snippet, "getSelectionText(${1:selection})");
    assert.equal(completionNamed("renderAsync").snippet, "renderAsync(${1:content}, ${2:options})");
    assert.equal(completionNamed("renderMarkdownAsync"), undefined);
  });
});

const fs = require("fs");
const path = require("path");
const { CompositeDisposable, waitWithSignal } = require("lumine");

const completionLoader = new (require("./completion-loader"))();
const packageDirectoryCacheDuration = 1000;

const MAX_PREFIX_LENGTH = 4096;
const PREFIX_PROBE_SIZE = 128;
const propertyPrefixPattern = /^lumine\.(?:[a-zA-Z_$][\w$]*\.)*(?:[a-zA-Z_$][\w$]*)?$/;
const propertyCharacter = /[\w$.]/;
const propertyBoundary = /[\s[(,=:]/;

function readPropertyPrefix(editor, { row, column }) {
  const limit = Math.max(0, column - MAX_PREFIX_LENGTH - 1);
  let prefix = "";
  let size = PREFIX_PROBE_SIZE;
  for (let end = column; end > limit; size *= 2) {
    const start = Math.max(limit, end - size);
    const text = editor.getTextInRange([
      [row, start],
      [row, end],
    ]);
    let first = text.length;
    while (first > 0 && propertyCharacter.test(text[first - 1])) first--;
    prefix = text.slice(first) + prefix;
    if (first > 0 || start === 0) {
      const atBoundary = first === 0 || propertyBoundary.test(text[first - 1]);
      return atBoundary && prefix.length <= MAX_PREFIX_LENGTH && propertyPrefixPattern.test(prefix)
        ? prefix
        : null;
    }
    end = start;
  }
  // The left edge of a clipped window supplies no delimiter.
  return null;
}

module.exports = {
  scopeSelector: ".source.coffee, .source.js",
  filterSuggestions: true,

  // Domain-expert tier: the one thing this answers is a `lumine.` member
  // access inside a Lumine package, and there it is the authoritative source.
  // It returns nothing anywhere else, so it costs the tiers below it nothing.
  // See "Ranking" in autocomplete's `docs/autocomplete.provider.md`; left
  // unset, the default of 1 puts these under every general-purpose provider.
  suggestionPriority: 4,
  inclusionPriority: 2,

  // The prefix is matched before the file is placed, so the only filesystem
  // work this provider does is skipped on every keystroke that is not a
  // `lumine.` member access — which is all but a handful of them.
  getSuggestions({ bufferPosition, editor, signal }) {
    const owner = this.subscriptions;
    if (!owner || owner.disposed || signal?.aborted || editor.isDestroyed()) return [];
    const match = readPropertyPrefix(editor, bufferPosition);
    if (!match) {
      return [];
    }
    if (!this.isEditingALuminePackageFile(editor)) {
      return;
    }
    if (this.completionReady) return this.getCompletions(match);
    const buffer = editor.getBuffer();
    const revision = buffer.getTextRevision();
    const pathRevision = buffer.getPathRevision();
    const mode = buffer.getLanguageMode();
    const current = () =>
      this.subscriptions === owner &&
      !owner.disposed &&
      !signal?.aborted &&
      !editor.isDestroyed() &&
      editor.getBuffer() === buffer &&
      buffer.getTextRevision() === revision &&
      buffer.getPathRevision() === pathRevision &&
      buffer.getLanguageMode() === mode;
    return this.ensureCompletions({ signal })
      .then((ready) => {
        // A manifest may have changed during the initial import. The
        // directory cache makes this a lookup unless it was invalidated.
        if (!ready || !current() || !this.isEditingALuminePackageFile(editor)) return [];
        return this.getCompletions(match);
      })
      .catch((error) => {
        if (!current()) return [];
        throw error;
      });
  },

  load() {
    this.unload();
    this.lifetime = new AbortController();
    this.packageDirectoryCache = new Map();
    this.subscriptions = new CompositeDisposable(
      lumine.project.onDidChangeFiles((events) => {
        if (events.some((event) => path.basename(event.path) === "package.json")) {
          this.clearPackageDirectoryCache();
        }
      }),
      lumine.project.onDidChangePaths(() => this.clearPackageDirectoryCache()),
      lumine.project.onDidInvalidateFiles(() => this.clearPackageDirectoryCache()),
    );
  },

  unload() {
    this.subscriptions?.dispose();
    this.subscriptions = null;
    this.lifetime?.abort();
    this.lifetime = null;
    this.completions = {};
    this.completionReady = false;
    this.completionPromise = null;
    this.clearPackageDirectoryCache();
  },

  clearPackageDirectoryCache() {
    this.packageDirectoryCache?.clear();
    this.packageDirectoryCacheExpiresAt = 0;
  },

  readMetadata(directory) {
    try {
      return JSON.parse(fs.readFileSync(path.join(directory, "package.json")));
    } catch {
      // No manifest here, or one that does not parse. Either way this
      // directory does not answer the question, and its parent still might.
      return null;
    }
  },

  isLuminePackage(metadata) {
    return metadata?.engines?.lumine?.length > 0;
  },

  isLumineCore(metadata) {
    return metadata?.name === "lumine";
  },

  isEditingALuminePackageFile(editor) {
    const editorPath = editor.getPath();
    if (editorPath == null) {
      return false;
    }
    const parsedPath = path.parse(editorPath);
    const basename = path.basename(parsedPath.dir);
    const configDirectory = lumine.getConfigDirPath();
    if (
      configDirectory &&
      path.relative(path.join(configDirectory, "init.js"), editorPath) === ""
    ) {
      return true;
    }
    if (basename === ".lumine") {
      if (parsedPath.base === "init.js") {
        return true;
      }
    }
    return this.isInLuminePackage(parsedPath.dir);
  },

  // Answered from the file's own path rather than from the project roots: a
  // root is not necessarily a package. This workspace is flat, so its root
  // holds one repository per directory and carries no manifest of its own, and
  // a scan one level deep would place none of its files. Every directory on
  // the way up is memoized against the answer the walk settled on, so a second
  // lookup anywhere under the same tree reuses it. Project manifest events
  // invalidate the cache immediately. Its short lifetime also covers files
  // outside project roots and filesystem observation gaps, without reading a
  // manifest on every completion request or owning more native watchers.
  isInLuminePackage(directory) {
    if (this.packageDirectoryCache == null) {
      this.packageDirectoryCache = new Map();
    }
    const now = Date.now();
    if (now >= (this.packageDirectoryCacheExpiresAt ?? 0)) {
      this.clearPackageDirectoryCache();
      this.packageDirectoryCacheExpiresAt = now + packageDirectoryCacheDuration;
    }
    const visited = [];
    let current = directory;
    let result = false;

    while (current) {
      const cached = this.packageDirectoryCache.get(current);
      if (cached !== undefined) {
        result = cached;
        break;
      }
      visited.push(current);
      const metadata = this.readMetadata(current);
      if (this.isLuminePackage(metadata) || this.isLumineCore(metadata)) {
        result = true;
        break;
      }
      const parent = path.dirname(current);
      current = parent === current ? null : parent;
    }

    for (const entry of visited) {
      this.packageDirectoryCache.set(entry, result);
    }
    return result;
  },

  loadClasses() {
    return completionLoader.load();
  },

  async ensureCompletions({ signal } = {}) {
    const owner = this.subscriptions;
    if (!owner || owner.disposed || signal?.aborted) return false;
    if (this.completionReady) return true;
    if (!this.completionPromise) {
      const pending = this.loadClasses()
        .then((classes) => {
          if (this.subscriptions !== owner || owner.disposed) return false;
          this.loadCompletions(classes, owner);
          return this.subscriptions === owner && !owner.disposed && this.completionReady;
        })
        .catch((error) => {
          if (this.completionPromise === pending) this.completionPromise = null;
          throw error;
        });
      this.completionPromise = pending;
    }
    // Drop each waiting editor immediately on unload. An individual request
    // cancellation leaves the shared import available to other editors.
    const lifetime = this.lifetime.signal;
    const waiting = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    const ready = await waitWithSignal(this.completionPromise, waiting, () => false);
    return ready && this.subscriptions === owner && !owner.disposed && !signal?.aborted;
  },

  loadCompletions(classes = require("../completions.json"), owner = this.subscriptions) {
    const table = {};
    this.loadProperty("lumine", "Environment", classes, table);
    for (const [accessPath, completions] of Object.entries(classes)) {
      if (accessPath.startsWith("lumine.")) table[accessPath] = { completions };
    }
    if (this.subscriptions === owner) {
      this.completions = table;
      this.completionReady = true;
    }
  },

  getCompletions(match) {
    if (!this.completionReady) this.loadCompletions();
    const completions = [];
    const dot = match.lastIndexOf(".");
    if (dot === -1) return completions;
    const initial = match[dot + 1]?.toLowerCase();
    const property = match.slice(0, dot);
    for (const completion of this.completions[property]?.completions ?? []) {
      if (!initial || completion.name[0].toLowerCase() === initial) {
        completions.push({ ...completion });
      }
    }
    return completions;
  },

  getPropertyClass(accessPath) {
    const value = accessPath
      .split(".")
      .slice(1)
      .reduce((current, name) => current?.[name], lumine);
    return value?.constructor?.name;
  },

  loadProperty(propertyName, className, classes, table = this.completions) {
    const classCompletions = classes[className];
    if (classCompletions == null) {
      return;
    }

    table[propertyName] = { completions: classCompletions };

    for (const completion of classCompletions) {
      if (completion.type === "property") {
        const accessPath = `${propertyName}.${completion.name}`;
        const propertyClass = this.getPropertyClass(accessPath);
        this.loadProperty(accessPath, propertyClass, classes, table);
      }
    }
  },
};

/* Minimal in-memory Firestore for River Bridge unit tests (only the API surface we use). */
type Data = Record<string, any>;

export type RecordedQuery = {
  path: string;
  filters: Array<[string, string, unknown]>;
  orderBy?: string;
  startAt?: unknown;
  endAt?: unknown;
  limit?: number;
};

function getPath(d: Data, field: string): unknown {
  return field.split(".").reduce<any>((o, k) => (o == null ? undefined : o[k]), d);
}

function snap(id: string, data: Data | undefined) {
  return {
    id,
    exists: data !== undefined,
    data: () => (data === undefined ? undefined :
      JSON.parse(JSON.stringify(data, replacer), reviver)),
    get: (f: string) => (data === undefined ? undefined : getPath(data, f)),
  };
}

// Keep Timestamp-like objects intact enough for tests.
function replacer(_k: string, v: any) {
  if (v && typeof v === "object" && typeof v.toMillis === "function") {
    return { __ts: v.toMillis() };
  }
  return v;
}
function reviver(_k: string, v: any) {
  if (v && typeof v === "object" && typeof v.__ts === "number") {
    const ms = v.__ts;
    return { toMillis: () => ms, toDate: () => new Date(ms) };
  }
  return v;
}

export class FakeFirestore {
  store = new Map<string, Data>();
  queries: RecordedQuery[] = [];
  private seq = 0;
  failCreate = false;

  collection(path: string) {
    return new FakeCollection(this, path);
  }

  doc(path: string) {
    return new FakeDoc(this, path);
  }

  async runTransaction<T>(fn: (t: FakeTxn) => Promise<T>): Promise<T> {
    const t = new FakeTxn();
    const out = await fn(t);
    for (const op of t.ops) await op();
    return out;
  }

  nextId() {
    this.seq += 1;
    return `auto${String(this.seq).padStart(4, "0")}`;
  }

  put(path: string, data: Data) {
    this.store.set(path, data);
  }

  get(path: string): Data | undefined {
    return this.store.get(path);
  }

  docsIn(collectionPath: string): Array<[string, Data]> {
    const out: Array<[string, Data]> = [];
    const depth = collectionPath.split("/").length + 1;
    for (const [k, v] of this.store) {
      if (k.startsWith(collectionPath + "/") && k.split("/").length === depth) {
        out.push([k.split("/").pop()!, v]);
      }
    }
    return out.sort((a, b) => a[0].localeCompare(b[0]));
  }
}

export class FakeTxn {
  ops: Array<() => Promise<void>> = [];
  async get(ref: FakeDoc) {
    return ref.get();
  }
  update(ref: FakeDoc, data: Data) {
    this.ops.push(() => ref.update(data));
    return this;
  }
  create(ref: FakeDoc, data: Data) {
    this.ops.push(() => ref.create(data));
    return this;
  }
  set(ref: FakeDoc, data: Data) {
    this.ops.push(() => ref.set(data));
    return this;
  }
}

export class FakeDoc {
  constructor(private readonly fs: FakeFirestore, readonly path: string) {}
  get id() {
    return this.path.split("/").pop()!;
  }
  collection(name: string) {
    return new FakeCollection(this.fs, `${this.path}/${name}`);
  }
  async get() {
    return snap(this.id, this.fs.get(this.path));
  }
  async create(data: Data) {
    if (this.fs.failCreate) throw new Error("boom");
    if (this.fs.store.has(this.path)) {
      const e = new Error("6 ALREADY_EXISTS") as Error & { code: number };
      e.code = 6;
      throw e;
    }
    this.fs.put(this.path, { ...data });
  }
  async set(data: Data) {
    this.fs.put(this.path, { ...data });
  }
  async update(data: Data) {
    const cur = this.fs.get(this.path);
    if (!cur) {
      const e = new Error("5 NOT_FOUND") as Error & { code: number };
      e.code = 5;
      throw e;
    }
    const next: Data = { ...cur };
    for (const [k, v] of Object.entries(data)) {
      if (!k.includes(".")) {
        next[k] = v;
        continue;
      }
      // Firestore dotted field paths: update nested keys without replacing the parent map.
      const parts = k.split(".");
      let node = next;
      for (const part of parts.slice(0, -1)) {
        node[part] = { ...(node[part] ?? {}) };
        node = node[part];
      }
      node[parts[parts.length - 1]] = v;
    }
    this.fs.put(this.path, next);
  }
  async delete() {
    this.fs.store.delete(this.path);
  }
}

export class FakeQuery {
  constructor(
    protected readonly fs: FakeFirestore,
    readonly path: string,
    protected readonly q: Omit<RecordedQuery, "path"> = { filters: [] },
  ) {}
  where(field: string, op: string, value: unknown) {
    const filters: RecordedQuery["filters"] = [...this.q.filters, [field, op, value]];
    return new FakeQuery(this.fs, this.path, { ...this.q, filters });
  }
  orderBy(field: string) {
    return new FakeQuery(this.fs, this.path, { ...this.q, orderBy: field });
  }
  startAt(v: unknown) {
    return new FakeQuery(this.fs, this.path, { ...this.q, startAt: v });
  }
  endAt(v: unknown) {
    return new FakeQuery(this.fs, this.path, { ...this.q, endAt: v });
  }
  limit(n: number) {
    return new FakeQuery(this.fs, this.path, { ...this.q, limit: n });
  }
  async get() {
    this.fs.queries.push({ path: this.path, ...this.q });
    let rows = this.fs.docsIn(this.path);
    for (const [f, op, v] of this.q.filters) {
      rows = rows.filter(([, d]) => {
        const x = getPath(d, f);
        if (op === "==") return x === v;
        if (op === "in") return (v as unknown[]).includes(x);
        throw new Error(`op ${op} unsupported`);
      });
    }
    if (this.q.orderBy) {
      const f = this.q.orderBy;
      rows = rows.filter(([, d]) => getPath(d, f) !== undefined);
      rows.sort((a, b) => String(getPath(a[1], f)).localeCompare(String(getPath(b[1], f))));
      if (this.q.startAt !== undefined) {
        rows = rows.filter(([, d]) => String(getPath(d, f)) >= String(this.q.startAt));
      }
      if (this.q.endAt !== undefined) {
        rows = rows.filter(([, d]) => String(getPath(d, f)) <= String(this.q.endAt));
      }
    }
    if (this.q.limit !== undefined) rows = rows.slice(0, this.q.limit);
    const docs = rows.map(([id, d]) => snap(id, d));
    return { docs, empty: docs.length === 0, size: docs.length };
  }
}

export class FakeCollection extends FakeQuery {
  constructor(fs: FakeFirestore, path: string) {
    super(fs, path);
  }
  doc(id?: string) {
    return new FakeDoc(this.fs, `${this.path}/${id ?? this.fs.nextId()}`);
  }
  async add(data: Data) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

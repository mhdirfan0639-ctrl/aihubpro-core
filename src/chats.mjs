import fs from 'node:fs';
import path from 'node:path';

const ID_RE = /^[a-z0-9]{8,40}$/;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGES = 2000;

/** Saved chats: one JSON file per chat under data/core/chats. Plain text on this PC, never sent anywhere. */
export class ChatStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'chats');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  static validId(id) { return typeof id === 'string' && ID_RE.test(id); }

  file(id) {
    if (!ChatStore.validId(id)) throw Object.assign(new Error('Bad chat id.'), { status: 400 });
    return path.join(this.dir, `${id}.json`);
  }

  list() {
    const out = [];
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const c = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
        out.push({ id: c.id, title: c.title, model: c.model, updatedAt: c.updatedAt, messages: c.messages.length });
      } catch { /* skip unreadable files */ }
    }
    return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 500);
  }

  get(id) {
    const f = this.file(id);
    if (!fs.existsSync(f)) return null;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  }

  put(id, input) {
    const f = this.file(id);
    const messages = Array.isArray(input?.messages) ? input.messages : null;
    if (!messages || messages.length === 0 || messages.length > MAX_MESSAGES) throw Object.assign(new Error('A chat needs between 1 and 2000 messages.'), { status: 400 });
    const clean = messages.map(m => {
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') throw Object.assign(new Error('Bad message in chat.'), { status: 400 });
      const o = { role: m.role, content: m.content };
      if (m.role === 'assistant') {
        if (typeof m.model === 'string') o.model = m.model.slice(0, 200);
        if (typeof m.meta === 'string') o.meta = m.meta.slice(0, 400);
        if (typeof m.reasoning === 'string') o.reasoning = m.reasoning.slice(0, 200000);
        if (m.media && (m.media.kind === 'image' || m.media.kind === 'video') && /^[a-f0-9]{24}\.(png|webm)$/.test(String(m.media.file))) {
          o.media = { kind: m.media.kind, file: m.media.file };
        }
        if (Array.isArray(m.calc)) o.calc = m.calc.slice(0, 3).map(x => ({ rows: Number(x?.rows) || 0, text: String(x?.text ?? '').slice(0, 6000) })).filter(x => x.text);
        if (Array.isArray(m.docs)) {
          o.docs = m.docs.slice(0, 12).map((x, i) => ({ n: i + 1, file: String(x?.file ?? '').slice(0, 300), where: String(x?.where ?? '').slice(0, 120) })).filter(x => x.file);
        }
        if (Array.isArray(m.council)) {
          o.council = m.council.slice(0, 5).map(x => ({ label: String(x?.label ?? '').slice(0, 2), model: String(x?.model ?? '').slice(0, 200), ok: x?.ok === true, text: String(x?.text ?? '').slice(0, 20000) })).filter(x => x.model);
        }
        if (Array.isArray(m.sources)) {
          o.sources = m.sources.slice(0, 10)
            .filter(x => x && typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
            .map((x, i) => ({ n: i + 1, title: String(x.title ?? '').slice(0, 200), url: x.url.slice(0, 2000) }));
        }
      }
      return o;
    });
    const chat = {
      id,
      title: String(input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Untitled chat',
      model: typeof input.model === 'string' ? input.model.slice(0, 200) : null,
      updatedAt: new Date().toISOString(),
      messages: clean,
    };
    const text = JSON.stringify(chat);
    if (Buffer.byteLength(text) > MAX_BYTES) throw Object.assign(new Error('This chat is too large to save (over 2 MB). Start a new chat.'), { status: 413 });
    fs.writeFileSync(f, text, 'utf8');
    return { id, title: chat.title, updatedAt: chat.updatedAt };
  }

  remove(id) {
    const f = this.file(id);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

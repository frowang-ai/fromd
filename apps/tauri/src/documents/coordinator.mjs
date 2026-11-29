import {findText} from './search.mjs';

const isMarkdownFile = path => /\.(?:md|markdown)$/i.test(path ?? '');

/** frowd document ownership and persistence. Editor buffers are not a second store. */
export class DocumentCoordinator {
  constructor(api, port, state, { autosaveMs = 220, fileSyncMs = 900, resourceTimeoutMs = 15000, pickerTimeoutMs = 120000, preferences = {} } = {}) {
    this.api = api; this.port = port; this.state = state; this.autosaveMs = autosaveMs; this.resourceTimeoutMs=resourceTimeoutMs;this.pickerTimeoutMs=pickerTimeoutMs;
    this.fileSyncMs = fileSyncMs;
    this.preferences = { autoSyncMarkdown: true, startupBehavior: 'restore', defaultUntitledName: '未命名笔记', ...preferences };
    this.startupOpenPending = null;
    this.buffers = new Map(); this.saves = new Map(); this.names = new Map(); this.nameSaves = new Map();
    this.sessions = new Map(); this.timers = new Map(); this.tail = Promise.resolve(); this.generation = 0; this.disposed = false;
    Object.assign(state, { documents: [], activeId: null, markdown: '', busy: false, loaded: false, error: '', pageError: '', saveState: '草稿已暂存', syncingId: null, fileSyncErrors: {}, importReport: null, undoRemoval: null, removalSequence: 0, layoutRevision: 0 });
  }
  setPreferences(preferences = {}) { this.preferences = { ...this.preferences, ...preferences }; }
  metadata(snapshot, selection = false) {
    this.state.documents = snapshot.documents.map(doc => {
      const name = this.names.get(doc.id);
      return name?.version !== name?.ack ? { ...doc, title: name.title } : doc;
    });
    if (selection) this.state.activeId = snapshot.activeId;
    this.state.undoRemoval = snapshot.undoRemoval ?? null;
    this.state.layoutRevision = snapshot.layoutRevision ?? 0;
    if (snapshot.warning) this.state.error = snapshot.warning;
  }
  report(error) { this.state.error = String(error?.message ?? error); }
  run(action) {
    const next = this.tail.catch(() => {}).then(async () => {
      if(this.terminal) throw Error('更新安装程序已启动，正在退出。');
      if(this.initializing) await this.initializing;
      if(!this.state.loaded) throw Error("页面仍在恢复，请稍候再试。");
      this.state.busy = true;
      let release;
      try {
        // Freeze is a real EditorPort operation, performed only after composition completes.
        release = await this.port.freeze?.();
        return await action();
      } catch (error) { this.report(error); throw error; }
      finally { if(!this.terminal){release?.(); this.state.busy = false;} }
    });
    this.tail = next; return next;
  }
  boot() {
    if(!this.initializing)this.initializing=this.initialize();
    return this.initializing;
  }
  async initialize() {
    await this.port.ready();
    let snapshot = await this.api.list();
    // A cold start with native paths opens those files without adding a draft.
    const hasHistory = snapshot.documents.length > 0;
    if (!hasHistory || this.preferences.startupBehavior === 'newPage') {
      this.startupOpenPending = await this.api.hasPendingOpen?.().catch(() => null) ?? null;
      if (!this.startupOpenPending) {
        try { snapshot = await this.api.create(this.preferences.defaultUntitledName); }
        catch (error) {
          if (!hasHistory) throw error;
          this.report(error);
        }
      }
    }
    this.metadata(snapshot, true);
    this.state.pageLoading = Boolean(snapshot.activeId);
    this.state.loaded = true;
    try { await this.loadActive(); }
    finally { this.state.pageLoading = false; }
  }
  async searchLive() {
    await this.port.waitComposition();
    const doc=this.capture() ? this.current() : null;
    return {doc,markdown:doc?this.state.markdown:'',documents:this.state.documents};
  }
  current() { return this.state.documents.find(doc => doc.id === this.state.activeId) ?? null; }
  async loadActive(preloaded = null) {
    const id = this.state.activeId;
    this.state.pageError = '';
    if (!id) { this.port.clear(); this.state.markdown = ''; return; }
    let read;
    try { read = preloaded ?? await this.api.read(id); }
    catch(error) { this.unavailable(id, error); return; }
    if (!preloaded) this.adoptMetadata(read);
    const savedView = this.buffers.get(id)?.savedView;
    this.buffers.set(id, { markdown: read.markdown, persisted: read.markdown, revision: read.revision, savedView });
    this.state.markdown = read.markdown;
    const generation = ++this.generation;
    const session=this.sessions.get(id);
    await this.port.ready();
    await this.port.activate({ ...read, generation, session: session?.markdown === read.markdown ? session : null });
  }
  unavailable(id, error) {
    this.port.clear();
    this.buffers.delete(id);
    this.sessions.delete(id);
    this.state.markdown = '';
    this.state.pageError = String(error?.message ?? error);
    if (this.current()?.bodyInDb === false) {
      this.state.documents = this.state.documents.map(doc => doc.id === id ? { ...doc, conflict: true } : doc);
    }
  }
  adoptMetadata({ id, revision, dirty, conflict, bodyInDb }) {
    this.state.documents = this.state.documents.map(doc => doc.id === id
      ? { ...doc, revision, dirty, conflict, bodyInDb } : doc);
  }
  capture() {
    const snapshot = this.port.capture();
    if (!snapshot || snapshot.id !== this.state.activeId || snapshot.generation !== this.generation) return;
    const buffer = this.buffers.get(snapshot.id);
    if (!buffer) return;
    buffer.markdown = snapshot.markdown; this.state.markdown = snapshot.markdown;
    this.sessions.set(snapshot.id, snapshot);
    return snapshot;
  }
  changed({ id, generation, markdown }) {
    if (id !== this.state.activeId || generation !== this.generation || !this.buffers.has(id)) return;
    this.buffers.get(id).markdown = markdown; this.state.markdown = markdown; this.state.saveState = '保存中…';
    this.schedule('body', () => this.flush());
    if (this.preferences.autoSyncMarkdown && isMarkdownFile(this.current()?.path)) {
      this.schedule('sync:' + id, () => {
        const next = this.tail.catch(() => {}).then(async () => {
          if (this.terminal || this.disposed || this.timers.has('sync:' + id) || this.state.activeId !== id) return;
          await this.flushAndSync([id]);
        });
        this.tail = next;
        return next;
      }, this.fileSyncMs);
    }
  }
  schedule(key, work, delay = this.autosaveMs) {
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key); if (!this.disposed) work().catch(error => this.report(error));
    }, delay));
  }
  async flushBody(id) {
    if (this.saves.has(id)) return this.saves.get(id);
    const promise = (async () => {
      const buffer = this.buffers.get(id); if (!buffer) return;
      for (;;) {
        if (id === this.state.activeId) this.capture();
        const markdown = buffer.markdown;
        if (markdown === buffer.persisted) break;
        // Reusing the revision after a lost acknowledgement is idempotent in SQLite.
        const revision = buffer.revision + 1;
        const confirmed = await this.api.update(id, markdown, revision);
        buffer.persisted = markdown; buffer.revision = confirmed.revision;
        this.adoptMetadata(confirmed);
        if (id === this.state.activeId) this.capture();
      }
    })();
    this.saves.set(id, promise);
    try { await promise; } finally { if (this.saves.get(id) === promise) this.saves.delete(id); }
  }
  nameChanged(id, title) {
    const doc = this.state.documents.find(doc => doc.id === id);
    if (!doc || doc.path) return;
    const previous = this.names.get(id) ?? { version: 0, ack: 0, title: doc.title };
    this.names.set(id, { ...previous, title, version: previous.version + 1 });
    doc.title = title; this.state.saveState = '保存中…';
    this.schedule('name:' + id, () => this.flushName(id));
  }
  async flushName(id) {
    if (this.nameSaves.has(id)) return this.nameSaves.get(id);
    const promise = (async () => {
      for (;;) {
        const name = this.names.get(id);
        if (!name || name.version === name.ack) return;
        const version = name.version;
        const reply = await this.api.rename(id, name.title);
        if (!this.state.documents.some(doc => doc.id === id)) return;
        const latest = this.names.get(id);
        if (latest.version === version) latest.ack = version;
        const confirmed=reply.documents.find(doc=>doc.id===id);
        if(confirmed&&latest.version===version)this.state.documents=this.state.documents.map(doc=>doc.id===id?{...doc,title:confirmed.title}:doc);
        // Never adopt unrelated documents, layout or selection from a rename acknowledgement.
        if (latest.version === version) return;
      }
    })();
    this.nameSaves.set(id, promise);
    try { await promise; } finally { if (this.nameSaves.get(id) === promise) this.nameSaves.delete(id); }
  }
  async flush() {
    if (this.flushing) return this.flushing;
    const work = (async () => {
      for (;;) {
        await this.port.waitComposition();
        const before = this.capture();
        const id = this.state.activeId;
        if (id) await this.flushBody(id);
        await Promise.all([...this.names.keys()].map(id => this.flushName(id)));
        const snapshot = this.capture();
        const view = JSON.stringify(snapshot?.viewState);
        const viewBuffer = this.buffers.get(snapshot?.id);
        if (viewBuffer && snapshot?.viewState && this.api.view && view !== viewBuffer.savedView) {
          await this.api.view(snapshot.id, snapshot.viewState);
          viewBuffer.savedView = view;
        }
        // Name/view acknowledgements may take time while autosave leaves editing enabled.
        await this.port.waitComposition();
        const latest = this.capture();
        const buffer = this.buffers.get(id);
        const namesPending = [...this.names.values()].some(name => name.version !== name.ack);
        const sameView = view === JSON.stringify(latest?.viewState);
        if (id === this.state.activeId && (!buffer || buffer.markdown === buffer.persisted) && !namesPending && sameView) break;
        if (!id && !before && !namesPending) break;
      }
      this.state.saveState = '草稿已暂存';
    })();
    this.flushing=work;
    try { await work; }
    catch (error) { this.state.saveState = '暂存失败'; throw error; }
    finally { if(this.flushing===work)this.flushing=null; }
  }
  async syncFile(id) {
    const doc = this.state.documents.find(doc => doc.id === id);
    if (!doc?.dirty || doc.conflict || !isMarkdownFile(doc.path)) return;
    this.state.syncingId = id;
    try {
      const reply = await this.api.syncFile(id, doc.path, doc.revision);
      const saved = reply.documents.find(item => item.id === id);
      if (saved) this.state.documents = this.state.documents.map(item =>
        item.id === id && item.revision === saved.revision && item.path === saved.path
          ? { ...item, dirty: saved.dirty, conflict: saved.conflict, bodyInDb: saved.bodyInDb } : item);
      delete this.state.fileSyncErrors[id];
    } catch (error) {
      // The SQLite revision is already acknowledged. A disk error cannot veto a layout or close.
      this.state.fileSyncErrors[id] = String(error?.message ?? error);
    } finally {
      this.state.syncingId = null;
    }
  }
  async flushAndSync(ids = this.state.documents.map(doc => doc.id)) {
    await this.flush();
    if (!this.preferences.autoSyncMarkdown) return;
    for (const id of new Set(ids)) await this.syncFile(id);
  }
  activate(id, location = null) {
    return this.run(async () => {
      if (!this.state.documents.some(doc => doc.id === id)) throw Error('页面已移除。');
      await this.flushAndSync([this.state.activeId]);
      // Read before changing layout so transient failures leave the current page intact.
      let read;
      try { read = await this.api.read(id); }
      catch (error) {
        if (this.state.documents.find(doc => doc.id === id)?.bodyInDb !== false) throw error;
        this.metadata(await this.api.activate(id), true);
        this.unavailable(id, error);
        return;
      }
      // Reading can commit a newer clean file body and revision. Adopt
      // that authority even if an old search hit is no longer present.
      const previous=this.buffers.get(id);
      const refreshed=previous&&(previous.persisted!==read.markdown||previous.revision!==read.revision);
      if(refreshed)this.sessions.delete(id);
      this.adoptMetadata(read);
      const refreshedCurrent=id===this.state.activeId&&refreshed;
      if(refreshedCurrent)await this.loadActive(read);
      const match=location?findText(read.markdown,location.needle):null;
      if(location&&!match)throw Error('内容已变化，请重新搜索。');
      const snapshot=await this.api.activate(id);
      this.metadata(snapshot, true);
      if(!refreshedCurrent)await this.loadActive(read);
      if(match)await this.port.revealMatch?.(match);
    });
  }
  create() {
    return this.run(async () => {
      await this.flushAndSync([this.state.activeId]); this.metadata(await this.api.create(this.preferences.defaultUntitledName), true); await this.loadActive();
    });
  }
  layout(action, id) {
    return this.run(async () => {
      const previousId = this.state.activeId;
      const ids = action === 'shelve' ? [id] : this.state.documents.filter(
        doc => !doc.shelved && (action === 'shelveAll' || (action === 'shelveOthers' && doc.id !== id))
      ).map(doc => doc.id);
      if (action === 'shelveOthers' || action === 'shelveAll') ids.push(previousId);
      await this.flushAndSync(ids);
      this.metadata(await this.api[action](id), true);
      // Preserve the live editor/history/selection for unrelated layout changes.
      if (previousId !== this.state.activeId) await this.loadActive();
    });
  }
  reorder(ids, expectedRevision) {
    return this.run(async () => {
      await this.flush();
      try {
        if(expectedRevision !== this.state.layoutRevision)throw Error('页面布局已变化，请重新拖动。');
        this.metadata(await this.api.reorder(ids,expectedRevision));
      } catch(error) {
        // A rejected drag never applies its optimistic order. Refresh the authority,
        // retaining the live session when selection has not changed.
        const snapshot=await this.api.list();
        if(snapshot.activeId===this.state.activeId)this.metadata(snapshot);
        else {
          const read=snapshot.activeId?await this.api.read(snapshot.activeId):null;
          this.metadata(snapshot,true);await this.loadActive(read);
        }
        throw error;
      }
    });
  }
  async resourceRequest(work, timeoutMs, message) {
    if(this.resourceFlight)throw Error('上次资源导入尚未结束，请等待后重试。');
    let timeout;
    const flight=Promise.resolve().then(work);
    this.resourceFlight=flight;
    flight.finally(()=>{if(this.resourceFlight===flight)this.resourceFlight=null}).catch(()=>{});
    const deadline=new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error(message)),timeoutMs)});
    try{return await Promise.race([flight,deadline])}finally{clearTimeout(timeout)}
  }
  pasteResources(owner,payload) {
    return this.run(async()=>{
      if(!owner||owner.id!==this.state.activeId||owner.generation!==this.generation)throw Error('页面已切换，本次资源未粘贴。');
      await this.flush();
      const prepared=await this.port.prepareResourcePaste(payload);
      let copied=[];
      if(prepared.assetCopy)copied=await this.resourceRequest(
        ()=>this.api.copyDocumentImages(owner.id,prepared.assetCopy,prepared.references),
        this.resourceTimeoutMs,'图片复制超时，正文未粘贴；已复制的图片保留，可稍后重试。');
      else if(prepared.references.length)await this.resourceRequest(
        ()=>this.api.reuseResources(owner.id,prepared.references,'clipboard-paste'),
        this.resourceTimeoutMs,'资源复用超时，正文未粘贴；迟到登记保留，请稍后重试。');
      if(owner.id!==this.state.activeId||owner.generation!==this.generation)throw Error('粘贴归属已变化，请重试。');
      await this.port.commitResourcePaste(prepared,copied);
      await this.flush();
    });
  }
  importResources(owner, files = null, kind = 'auto', position = null, dropState = null, dropMode = null) {
    return this.run(async () => {
      if(!owner||owner.id!==this.state.activeId||owner.generation!==this.generation)throw Error('页面已切换，本次资源未插入。');
      await this.flush();
      const id=owner.id,generation=owner.generation;
      const result=await this.resourceRequest(()=>files?this.api.importResources(id,files,kind):this.api.chooseResources(id,kind),
        files?this.resourceTimeoutMs:this.pickerTimeoutMs,'资源导入超时，正文未插入；迟到资源只保留登记，请稍后重试。');
      if(result.cancelled)return result;
      if(id!==this.state.activeId||generation!==this.generation)throw Error('资源归属已变化，本次未插入正文。');
      await this.port.insertResources(result.resources, position, dropState, dropMode);
      await this.flush();
      return result;
    });
  }
  save(id = this.state.activeId, saveAs = false) {
    return this.run(async () => {
      await this.flush();
      const result = await this.api.save(id, saveAs);
      if (result.snapshot) {
        this.metadata(result.snapshot);
        delete this.state.fileSyncErrors[id];
        // Saving a clean file can first adopt a newer revision from disk.
        if (id === this.state.activeId && this.current()?.revision !== this.buffers.get(id)?.revision) {
          await this.loadActive();
        }
      }
      return result;
    });
  }
  exportPdf() {
    return this.run(async () => {
      await this.flush();
      const doc = this.current();
      const buffer = this.buffers.get(doc?.id);
      if (!buffer) throw Error('请先打开可用的页面。');
      // Copy identity/body/title/revision while this command owns the frozen
      // editor. Neither a queued page switch nor an autosave can change the job.
      return this.api.exportPdf({ id: doc.id, title: doc.title, markdown: buffer.markdown, revision: buffer.revision }, this.preferences);
    });
  }
  findTarget(target, query, checkContent = false, matchCase = false) {
    const owner = this.port.capture();
    if (!target || target.cancelled || !query || target.query !== query || !owner || owner.id !== target.id || owner.generation !== target.generation || (owner.viewState?.mode && owner.viewState.mode !== target.mode)) { throw Error('查找结果已失效，请重新查找。'); }
    if (Boolean(target.matchCase) !== Boolean(matchCase)) throw Error('查找条件已变化，请重新查找。');
    if (checkContent && target.markdown !== undefined && target.markdown !== owner.markdown) throw Error('正文已变化，请重新查找后替换。');
    return owner;
  }
  findReplace(query, index = 0, target, matchCase = false) {
    return this.run(async () => {
      const cancelled = () => ({ cancelled: true, count: 0, index: -1, limited: false, mode: target?.mode ?? 'rendered' });
      if (target?.cancelled) return cancelled();
      await this.port.waitComposition();
      if (target?.cancelled) return cancelled();
      this.findTarget(target, query, false, matchCase);
      const result = await this.port.findReplace(query, index, true, matchCase);
      if (target?.cancelled) return cancelled();
      target.markdown = this.findTarget(target, query, false, matchCase).markdown;
      return result;
    });
  }
  findPassive(query, index = 0, target, matchCase = false) {
    const cancelled = () => ({ cancelled: true, count: 0, index: -1, limited: false, mode: target?.mode ?? 'rendered' });
    const next = this.tail.catch(() => {}).then(async () => {
      if (!this.state.loaded || target?.cancelled) return cancelled();
      await this.port.waitComposition();
      if (target?.cancelled) return cancelled();
      this.findTarget(target, query, false, matchCase);
      const result = await this.port.findReplace(query, index, false, matchCase);
      if (target?.cancelled) return cancelled();
      target.markdown = this.findTarget(target, query, false, matchCase).markdown;
      return result;
    });
    this.tail = next;
    return next;
  }
  replaceFind(query, replacement, index = 0, all = false, target, matchCase = false) {
    return this.run(async () => { this.findTarget(target, query, true, matchCase); await this.flush(); this.findTarget(target, query, true, matchCase); const result = await this.port.replaceFind(query, replacement, index, all, matchCase); this.findTarget(target, query, false, matchCase); await this.flush(); return result; });
  }
  importFile() {
    return this.run(async()=>{
      await this.flushAndSync([this.state.activeId]);
      const result=await this.resourceRequest(()=>this.api.chooseImport(),this.pickerTimeoutMs,'文件选择/读取超时，未创建页面；请等待原请求结束后重试。');
      if(result.cancelled)return result;
      const source=result.source,plan=await this.port.prepareFileImport(source);
      const resources=await this.resourceRequest(()=>this.api.prepareImportResources(source.token,plan.references),this.resourceTimeoutMs,'导入资源校验超时，未创建页面；迟到结果不会自动导入。');
      const markdown=plan.finish(resources);
      // Do not abandon the final atomic create: a late commit must never create
      // a hidden page after reporting failure or allow an overlapping close.
      let snapshot,ackWarning='';
      try { snapshot=await this.api.commitImport(source.token,markdown); }
      catch(error) {
        // The source token is also the reserved docId. Reconcile an uncertain
        // final acknowledgement rather than creating a second/hidden draft.
        const current=await this.api.list();
        if(!current.documents.some(doc=>doc.id===source.token))throw error;
        const confirmed=await this.api.read(source.token);
        if(confirmed.path!==null||confirmed.markdown!==markdown)throw Error('导入页已创建但内容不一致，请查看页面列表，勿重复导入。');
        snapshot=current;ackWarning='导入已保存，提交回执异常已核对：'+String(error?.message??error);
      }
      this.metadata(snapshot,true);
      const doc=this.current();
      await this.loadActive({...doc,markdown});
      const warnings=[...plan.warnings,ackWarning].filter(Boolean);
      this.state.error='';this.state.importReport=warnings.length?{id:doc.id,text:warnings.join(' ')}:null;
      return {cancelled:false,id:doc.id,warnings};
    });
  }
  open() {
    return this.run(async () => {
      await this.flushAndSync([this.state.activeId]); const result = await this.api.open();
      if (!result.cancelled) { this.metadata(result.snapshot, true); await this.loadActive(); }
    });
  }
  // Paths queued natively (Open With, Dock, second instance, window drop) are
  // opened in the same serial/flush order as File > Open. The renderer supplies
  // no path; the host drains its own queue and activates the last opened file.
  openPending() {
    return this.run(async () => {
      await this.flushAndSync([this.state.activeId]);
      const result = await this.api.openPending();
      if (result.snapshot) { this.metadata(result.snapshot, true); await this.loadActive(); }
      if (result.errors?.length) this.state.error = result.errors.join(' ');
      return result;
    });
  }
  remove(id, ask) {
    return this.run(async () => {
      await this.flush();
      const doc = this.state.documents.find(doc => doc.id === id); if (!doc) return;
      const requiresDecision = doc.path ? doc.conflict || doc.dirty :
        (this.buffers.get(id)?.markdown ?? (await this.api.read(id)).markdown).trim().length > 0;
      const decision = requiresDecision ? await ask(doc) : 'discard';
      if (decision === 'cancel') return;
      if (decision === 'save') {
        let saved;
        try { saved = await this.api.save(id, Boolean(doc.conflict)); }
        catch (error) {
          const snapshot = await this.api.list().catch(() => null);
          if (snapshot) this.metadata(snapshot);
          throw error;
        }
        if (saved.cancelled) return;
        this.metadata(saved.snapshot);
      }
      const previousId = this.state.activeId;
      this.metadata(await this.api.remove(id, decision === 'save' ? 'saved' : 'discard'), true);
      this.state.removalSequence++;
      this.buffers.delete(id); this.sessions.delete(id); this.names.delete(id);
      delete this.state.fileSyncErrors[id];
      clearTimeout(this.timers.get('sync:' + id)); this.timers.delete('sync:' + id);
      clearTimeout(this.timers.get('name:' + id)); this.timers.delete('name:' + id);
      if (previousId !== this.state.activeId) await this.loadActive();
    });
  }
  undoRemove() {
    return this.run(async () => { await this.flushAndSync([this.state.activeId]); const old = this.state.activeId; this.metadata(await this.api.undo(), true); if (old !== this.state.activeId) await this.loadActive(); });
  }
  handoffUpdate(install) {
    return this.run(async () => {
      await this.flushAndSync();
      await Promise.all([...this.saves.values(), ...this.nameSaves.values()]);
      await this.api.checkpoint();
      await install();
      // Only a successful native spawn commits this exit. Keep the editor frozen
      // and reject queued mutations during the IPC-reply -> process-exit interval.
      this.terminal = true;
      this.timers.forEach(clearTimeout); this.timers.clear();
    });
  }
  drain() { return this.run(async () => { await this.flushAndSync(); await Promise.all(this.saves.values()); await this.api.checkpoint(); }); }
  close() { return this.run(async () => { await this.flushAndSync(); await this.api.checkpoint(); await this.api.closeReady(); }); }
  dispose() { this.disposed = true; this.timers.forEach(clearTimeout); this.timers.clear(); }
}

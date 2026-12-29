import {
  memo,
  useState,
  useRef,
  useEffect,
  type KeyboardEvent,
  type ClipboardEvent,
} from 'react';
import type { Translator } from '../i18n';
import type { ImageAttachment, SlashCmdMeta, MentionItem, DroppedFile } from '../../../shared/protocol';
import { send, saveState, readState } from '../vscodeApi';
import { plainWithSpell } from '../util/highlight';
import {
  ensureSpell,
  spellReady,
  suggest,
  addUserWord,
  ignoreWord,
  onSpellUpdate,
  type Suggestions,
} from '../spell/spell';
import { useImageViewer } from './ImageViewer';
import { SpellDropdown } from './SpellDropdown';
import { Tooltip } from './Tooltip';
import { SlashMenu } from './SlashMenu';

interface Props {
  t: Translator;
  locale: string;
  correctEnabled: boolean;
  spellCheck: boolean; // spell-check while typing (marks words in the overlay)
  busy: boolean;
  disabled: boolean;
  slashCommands: string[];
  slashMeta: Record<string, SlashCmdMeta>;
  slashBusy: boolean;
  allExpanded: boolean;
  // Draft a restaurar no input (ex.: cancelou o gate de effort). Muda de ref p/ disparar.
  injectDraft?: { text: string; images: ImageAttachment[] } | null;
  onDraftInjected?: () => void;
  // Text to insert into the input without erasing what is already there (e.g. a credential value
  // released by the vault). Its ref changes to trigger the insertion.
  injectText?: { text: string } | null;
  onTextInjected?: () => void;
  onToggleExpandAll: () => void;
  onSend: (text: string, images: ImageAttachment[]) => void;
  onStop: () => void;
  onVoiceDict?: () => void; // opens the dictation dictionary modal
  onCredentials?: () => void; // abre o cofre de credenciais (TOTP 2FA)
  onRemoteControl?: () => void; // publishes this session for remote control (phone/app)
  canRemoteControl?: boolean; // there is a live session id to publish
  remoteActive?: boolean; // a aba já está sob Remote Control (terminal conduzindo)
  remotePhase?: 'connecting' | 'active' | 'failed' | 'cloud' | 'offline'; // o que se SABE da conexão remota
}

interface PendingImage {
  id: string;
  mediaType: string;
  data: string; // base64 without the prefix
  url: string; // data URL for the preview
}

let seq = 0;
const rid = () => `c_${Date.now()}_${seq++}`;

// Memoised for the same reason as Timeline: the composer holds the draft in local state, so
// a stream delta has nothing new to tell it, yet every delta used to re-render it — and with
// it the highlight.js pass over the draft. Its handlers are useCallback-stable in App.
export const Composer = memo(function Composer({
  t,
  locale,
  correctEnabled,
  spellCheck,
  busy,
  disabled,
  slashCommands,
  slashMeta,
  slashBusy,
  allExpanded,
  injectDraft,
  onDraftInjected,
  injectText,
  onTextInjected,
  onToggleExpandAll,
  onSend,
  onStop,
  onVoiceDict,
  onCredentials,
  onRemoteControl,
  canRemoteControl,
  remoteActive,
  remotePhase,
}: Props) {
  const [text, setText] = useState('');
  const [images, setImages] = useState<PendingImage[]>([]);
  const openImage = useImageViewer();
  const [slashIdx, setSlashIdx] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  // @-mention: the token being typed + the host's results + the selected index.
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionItems, setMentionItems] = useState<MentionItem[]>([]);
  const [mentionIdx, setMentionIdx] = useState(0);
  const mentionReq = useRef('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const hadFocus = useRef(false); // the textarea was focused when the window lost focus
  const hlRef = useRef<HTMLPreElement>(null); // plain-text mirror behind the textarea (height + spell marks)
  const baseH = useRef(0); // default height (rows=2), captured on the first measurement
  // Voice dictation: button state + the text base when it started. The mic capture
  // happens IN THE HOST (the VSCode webview blocks getUserMedia); here we only signal it.
  const [recording, setRecording] = useState(false);
  const [connecting, setConnecting] = useState(false); // mic clicked, waiting for WS+audio (spinner)
  const [correcting, setCorrecting] = useState(false); // corrigindo texto (input readonly)
  const recordingRef = useRef(false); // synchronous mirror for the listeners (no stale closure)
  const voiceBaseRef = useRef('');
  // Spell-checker: tick forces an overlay re-render when the dictionaries
  // finish loading; spellMenu controls the open correction dropdown.
  const [spellTick, setSpellTick] = useState(0);
  const [spellMenu, setSpellMenu] = useState<{
    word: string;
    start: number;
    left: number;
    top: number; // y below the word (preferred position)
    anchorTop: number; // y do topo da palavra (p/ inverter o menu pra cima)
    sug: Suggestions | null; // null = loading suggestions from the host
  } | null>(null);

  // Spell-checker client: hooks the listener and re-renders the overlay whenever
  // chega veredito novo do host (palavras marcadas/desmarcadas).
  useEffect(() => {
    void ensureSpell();
    const off = onSpellUpdate(() => setSpellTick((n) => n + 1));
    return off;
  }, []);

  // Auto-expands the height (up to 4x) and updates the highlight mirror.
  //
  // This used to write height:'auto' and then read scrollHeight. That pair forces a
  // SYNCHRONOUS full-document reflow on EVERY keystroke, and the composer is a flex sibling
  // of the timeline, so the cost grew with the transcript until typing became unusable in
  // long sessions. Two changes fix it without changing the behaviour:
  //
  //  - We measure the mirror <pre> instead. It carries the same text under the same font,
  //    padding and wrapping rules (both share one CSS rule) and is overflow:hidden, so its
  //    scrollHeight IS the natural content height — no need to un-set our own height first.
  //  - The result is memoised, so the common keystroke (same line count) writes no style at
  //    all and never dirties layout.
  const lastH = useRef(-1);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const hl = hlRef.current;
    // The trailing \n guarantees the last line (and trailing breaks) have height in the mirror.
    // Plain text only — no syntax colouring in the editor; spell=true still marks wrong words
    // (after the dictionaries load; spellTick).
    if (hl) hl.innerHTML = `${plainWithSpell(text, spellCheck && spellReady())}\n`;
    if (!baseH.current) baseH.current = el.clientHeight; // 2 lines, before any inline height
    const max = baseH.current * 4;
    const natural = hl ? hl.scrollHeight : el.scrollHeight;
    const next = Math.max(Math.min(natural, max), baseH.current);
    if (next === lastH.current) return; // same height: don't touch style, don't invalidate layout
    lastH.current = next;
    el.style.height = `${next}px`;
    el.style.overflowY = natural > max ? 'auto' : 'hidden';
  }, [text, spellTick, spellCheck]);

  // Focus lost when coming back from another app: when the VSCode window is reactivated, the
  // webview reconciles focus and BLURs the active element RIGHT AFTER the click — the
  // textarea, which the click had just focused, loses focus. Re-arm: if the textarea
  // was focused on the way out, restore it on return, unless the user has already
  // focado outro controle (activeElement !== body/null/textarea).
  useEffect(() => {
    const onWinBlur = () => {
      hadFocus.current = document.activeElement === ref.current;
    };
    const restore = () => {
      const el = ref.current;
      if (!el || disabled) return;
      const ae = document.activeElement;
      if (ae === null || ae === document.body || ae === el) {
        el.focus();
        return true;
      }
      return false;
    };
    const onWinFocus = () => {
      if (!hadFocus.current) return;
      // VSCode's blur is asynchronous; it retries for a few moments until it catches.
      requestAnimationFrame(() => restore());
      window.setTimeout(restore, 50);
      window.setTimeout(restore, 150);
    };
    window.addEventListener('blur', onWinBlur);
    window.addEventListener('focus', onWinFocus);
    return () => {
      window.removeEventListener('blur', onWinBlur);
      window.removeEventListener('focus', onWinFocus);
    };
  }, [disabled]);

  const syncScroll = () => {
    const el = ref.current;
    const hl = hlRef.current;
    if (el && hl) {
      hl.scrollTop = el.scrollTop;
      hl.scrollLeft = el.scrollLeft;
    }
  };

  // Slash menu: open when the text is a single "/..." token and there are matches.
  const slashQuery =
    !slashDismissed && /^\/[^\s]*$/.test(text) ? text.slice(1).toLowerCase() : null;
  const slashMatches =
    slashQuery !== null
      ? slashCommands.filter((c) => c.toLowerCase().includes(slashQuery)).slice(0, 8)
      : [];
  const slashOpen = slashMatches.length > 0;

  const pickSlash = (cmd: string) => {
    setText(`/${cmd} `);
    setSlashDismissed(true);
    requestAnimationFrame(() => ref.current?.focus());
  };
  // requestId -> paste context (bitmaps for a screenshot; directPaths for the non-Windows fallback).
  const pending = useRef<Map<string, { bitmaps: File[]; directPaths: string[] }>>(new Map());

  // Host response: has path(s) -> insert; empty -> fallback (bitmap or directPaths).
  useEffect(() => {
    const h = (e: MessageEvent) => {
      const m = e.data;
      if (m?.kind === 'resolvedPath' && pending.current.has(m.requestId)) {
        const ctx = pending.current.get(m.requestId) ?? { bitmaps: [], directPaths: [] };
        pending.current.delete(m.requestId);
        if (m.text) insertAtCaret(m.text); // host autoritativo (Windows): acentos OK
        else if (ctx.directPaths.length) requestPaths(ctx.directPaths); // non-Windows
        else ctx.bitmaps.forEach(attachImage); // it was a screenshot
      } else if (m?.kind === 'insertText' && m.text) {
        insertAtCaret(m.text);
      }
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, []);

  // Joins two snippets with a space when needed.
  const joinText = (a: string, b: string) => (a && !/\s$/.test(a) ? `${a} ${b}` : `${a}${b}`);

  // Transcriptions coming from the host (STT): a partial updates live; a final one pins it.
  useEffect(() => {
    const h = (e: MessageEvent) => {
      const m = e.data;
      if (m?.kind === 'voiceReady') {
        setConnecting(false); // WS + audio flowing: drop the spinner, you may speak
      } else if (m?.kind === 'voiceTranscript') {
        if (!recordingRef.current) return; // ignores late transcriptions (stopped/typed)
        if (m.isFinal) {
          voiceBaseRef.current = joinText(voiceBaseRef.current, m.text);
          setText(voiceBaseRef.current);
        } else {
          setText(joinText(voiceBaseRef.current, m.text));
        }
      } else if (m?.kind === 'voiceClosed') {
        stopVoice();
      } else if (m?.kind === 'voiceError') {
        // eslint-disable-next-line no-console
        console.warn('[voice] error:', m.message);
        stopVoice();
      } else if (m?.kind === 'voiceCorrected') {
        voiceBaseRef.current = m.text;
        setText(m.text); // swaps in the corrected text
        setCorrecting(false); // libera o input p/ RW
        requestAnimationFrame(() => ref.current?.focus());
      } else if (m?.kind === 'voiceCorrectError') {
        setCorrecting(false); // keeps the original, unblocks
      }
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stopVoice = () => {
    if (recordingRef.current) send({ kind: 'voiceStop' });
    recordingRef.current = false;
    setRecording(false);
    setConnecting(false);
  };

  const toggleVoice = () => {
    if (recording) {
      stopVoice();
      // Correction enabled: locks the input (readonly) and asks Haiku to correct it.
      if (correctEnabled && text.trim()) {
        setCorrecting(true);
        send({ kind: 'voiceCorrect', text });
      }
    } else {
      if (disabled || correcting) return;
      voiceBaseRef.current = text;
      recordingRef.current = true;
      setRecording(true);
      setConnecting(true); // spinner until the host signals voiceReady (mic alive)
      send({ kind: 'voiceStart', language: locale }); // host abre o WS e captura o mic (ffmpeg)
      requestAnimationFrame(() => ref.current?.focus()); // focus the input when turning it on
    }
  };

  const insertAtCaret = (s: string) => {
    const el = ref.current;
    setText((prev) => {
      if (!el) return prev ? `${prev} ${s}` : s;
      const start = el.selectionStart ?? prev.length;
      const end = el.selectionEnd ?? prev.length;
      const before = prev.slice(0, start);
      const after = prev.slice(end);
      const sep = before && !before.endsWith(' ') ? ' ' : '';
      const next = `${before}${sep}${s}${after}`;
      const pos = before.length + sep.length + s.length;
      requestAnimationFrame(() => {
        el.focus();
        el.selectionStart = el.selectionEnd = pos;
      });
      return next;
    });
  };

  const attachImage = (f: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      const comma = url.indexOf(',');
      const data = comma >= 0 ? url.slice(comma + 1) : '';
      setImages((prev) => [...prev, { id: rid(), mediaType: f.type || 'image/png', data, url }]);
    };
    reader.readAsDataURL(f);
  };

  const requestPaths = (absPaths: string[]) => {
    const requestId = rid();
    pending.current.set(requestId, { bitmaps: [], directPaths: [] });
    send({ kind: 'resolvePaths', requestId, absPaths });
  };

  // Drag-and-drop of files does what pasting files copied in the file manager does: their
  // paths go into the prompt. The editor's own explorer hands the paths over in the drag; a
  // file from the OS's explorer arrives as content only, so it goes to the host, which recovers
  // the real path where the host allows it and otherwise saves a copy to point at.
  //
  // The whole panel is the drop zone, and it is claimed on the window in the CAPTURE phase on
  // purpose. VS Code's webview preload listens for dragenter/dragover on the same window (bubble
  // phase) and reports every file drag to the workbench: 'drag-start' on dragenter, and 'drag'
  // with the Shift state on EVERY dragover, without looking at defaultPrevented. The workbench
  // answers a 'drag' without Shift by setting pointer-events:none on the webview (its
  // windowDidDragStart), so the editor drop overlay takes the drag and opens the file as a
  // document. Preventing the default is not enough: the event must not reach the preload at
  // all, so it is stopped here, at the window's capture phase, before any bubble listener.
  const onDrop = (e: globalThis.DragEvent) => {
    const dt = e.dataTransfer;
    if (!dt || !isFileDrag(dt)) return; // dragged text: the textarea's default
    e.preventDefault();
    if (disabled || correcting) return;
    const paths = droppedPaths(dt);
    if (paths.length) {
      requestPaths(paths);
      return;
    }
    const files = Array.from(dt.files || []);
    if (!files.length) return;
    const requestId = rid();
    // Nothing comes back for an image the host could not place: it is attached instead.
    pending.current.set(requestId, { bitmaps: files.filter((f) => f.type.startsWith('image/')), directPaths: [] });
    void Promise.all(files.map(readDropped)).then((dropped) => send({ kind: 'dropFiles', requestId, files: dropped }));
  };

  const dropRef = useRef(onDrop);
  dropRef.current = onDrop;
  useEffect(() => {
    const claim = (e: globalThis.DragEvent) => {
      if (!isFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.dataTransfer.dropEffect = 'copy';
    };
    const drop = (e: globalThis.DragEvent) => dropRef.current(e);
    window.addEventListener('dragenter', claim, true);
    window.addEventListener('dragover', claim, true);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', claim, true);
      window.removeEventListener('dragover', claim, true);
      window.removeEventListener('drop', drop);
    };
  }, []);

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const fileItems = Array.from(cd.items || []).filter((it) => it.kind === 'file');
    if (fileItems.length === 0) return; // texto normal: cola direto

    e.preventDefault();

    // Webview fallbacks (used only when the host returns no files — e.g. non-Windows).
    const directPaths: string[] = [];
    const bitmaps: File[] = [];
    for (const it of fileItems) {
      const f = it.getAsFile();
      if (!f) continue;
      const p = (f as unknown as { path?: string }).path;
      if (p) directPaths.push(p);
      else if (f.type.startsWith('image/')) bitmaps.push(f);
    }
    if (directPaths.length === 0) {
      const uri = cd.getData('text/uri-list');
      for (const line of uri.split('\n').map((s) => s.trim())) {
        if (line.startsWith('file:')) directPaths.push(fileUriToPath(line));
      }
    }

    // Authoritative source: the host reads the OS FileDropList (exact Unicode path, accents OK).
    // When it comes back empty (it was a screenshot or a non-Windows OS) -> bitmap/directPaths.
    const requestId = rid();
    pending.current.set(requestId, { bitmaps, directPaths });
    send({ kind: 'readClipboardFiles', requestId });
  };

  // Anti-perda do rascunho/ditado: na montagem, restaura do estado local do
  // webview (survives a renderer reload/crash and a VSCode restart).
  useEffect(() => {
    const saved = readState<{ draft?: string }>()?.draft;
    if (saved && !text) {
      voiceBaseRef.current = saved;
      setText(saved);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mirrors the current text in the local state (setState) and in the HOST (survives the
  // renderer's death — blank screen). Debounced so it doesn't flood. Restored on reload.
  const draftTimer = useRef<number | undefined>(undefined);
  const mirroredOnce = useRef(false);
  useEffect(() => {
    // Doesn't erase the host's draft on mount with empty text (a race with the
    // restore still on its way). It only starts mirroring after the first content.
    if (!mirroredOnce.current && !text) return;
    mirroredOnce.current = true;
    window.clearTimeout(draftTimer.current);
    draftTimer.current = window.setTimeout(() => {
      saveState({ draft: text });
      send({ kind: 'draftChanged', text });
    }, 350);
    return () => window.clearTimeout(draftTimer.current);
  }, [text]);

  // Restaura um draft (ex.: cancelou o gate de effort: o texto havia sido limpo;
  // or post-crash recovery coming from the host).
  useEffect(() => {
    if (!injectDraft) return;
    setText(injectDraft.text);
    setImages(
      injectDraft.images.map((i) => ({
        id: rid(),
        mediaType: i.mediaType,
        data: i.data,
        url: `data:${i.mediaType};base64,${i.data}`,
      })),
    );
    requestAnimationFrame(() => ref.current?.focus());
    onDraftInjected?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [injectDraft]);

  // Inserts text (a credential value) at the cursor position, without erasing the rest.
  useEffect(() => {
    if (!injectText) return;
    const ins = injectText.text;
    const el = ref.current;
    setText((prev) => {
      const start = el?.selectionStart ?? prev.length;
      const end = el?.selectionEnd ?? prev.length;
      return prev.slice(0, start) + ins + prev.slice(end);
    });
    requestAnimationFrame(() => ref.current?.focus());
    onTextInjected?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [injectText]);

  const submit = () => {
    // Sending during dictation: ends the capture NOW (without correction) and cancels a
    // pending correction — otherwise the button keeps recording and late transcriptions
    // repopulate the area after the clear. recordingRef=false BEFORE so the
    // voiceTranscript listener ignores whatever still arrives.
    if (recordingRef.current) {
      recordingRef.current = false;
      setRecording(false);
      setConnecting(false);
      send({ kind: 'voiceStop' });
    }
    if (correcting) setCorrecting(false); // cancels the correction in progress, sends what it has
    const v = text.trim();
    if ((!v && images.length === 0) || disabled) return;
    // Under Remote Control, sending from the local composer takes the wheel back: turn the
    // remote off (onRemoteControl is a toggle, off when it's on) and then send the text.
    if (remoteActive) onRemoteControl?.();
    onSend(
      v,
      images.map((i) => ({ mediaType: i.mediaType, data: i.data })),
    );
    setText('');
    setImages([]);
    setMention(null);
    // Sent: clears the mirrored draft (local + host) so old text isn't restored.
    saveState({ draft: '' });
    send({ kind: 'draftChanged', text: '' });
    requestAnimationFrame(() => ref.current?.focus());
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIdx((i) => (i + 1) % mentionItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIdx((i) => (i - 1 + mentionItems.length) % mentionItems.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pickMention(mentionItems[Math.min(mentionIdx, mentionItems.length - 1)]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    if (slashOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pickSlash(slashMatches[Math.min(slashIdx, slashMatches.length - 1)]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit(); // submit() already ends dictation/correction in progress and sends
    }
  };

  // Click on the textarea: when the caret lands on a marked word (.spell-error in the
  // overlay), abre o dropdown ancorado no span correspondente.
  const openSpellAt = (caret: number) => {
    const hl = hlRef.current;
    if (!hl) return setSpellMenu(null);
    for (const sp of Array.from(hl.querySelectorAll<HTMLElement>('.spell-error'))) {
      const start = Number(sp.dataset.ss);
      const word = sp.dataset.sw ?? sp.textContent ?? '';
      if (caret >= start && caret <= start + word.length) {
        const r = sp.getBoundingClientRect();
        setSpellMenu({ word, start, left: r.left, top: r.bottom + 2, anchorTop: r.top, sug: null });
        // Suggestions come from the host (asynchronous); filled in when they arrive.
        void suggest(word).then((s) =>
          setSpellMenu((cur) => (cur && cur.word === word && cur.start === start ? { ...cur, sug: s } : cur)),
        );
        return;
      }
    }
    setSpellMenu(null);
  };

  const applySpell = (replacement: string) => {
    if (!spellMenu) return;
    const { start, word } = spellMenu;
    setText((prev) => prev.slice(0, start) + replacement + prev.slice(start + word.length));
    setSpellMenu(null);
    const pos = start + replacement.length;
    requestAnimationFrame(() => {
      const el = ref.current;
      if (el) {
        el.focus();
        el.selectionStart = el.selectionEnd = pos;
      }
    });
  };

  const addSpell = () => {
    if (!spellMenu) return;
    addUserWord(spellMenu.word);
    setSpellMenu(null);
    setSpellTick((n) => n + 1);
  };
  const ignoreSpell = () => {
    if (!spellMenu) return;
    ignoreWord(spellMenu.word);
    setSpellMenu(null);
    setSpellTick((n) => n + 1);
  };

  // @-mention: detects an "@..." token immediately before the caret and asks for files.
  const mentionTimer = useRef<number | undefined>(undefined);
  const detectMention = (value: string, caret: number) => {
    const m = /(^|\s)@([^\s@]*)$/.exec(value.slice(0, caret));
    if (!m) {
      if (mention) setMention(null);
      return;
    }
    const query = m[2];
    const start = caret - query.length - 1; // posição do '@'
    setMention({ start, query });
    setMentionIdx(0);
    window.clearTimeout(mentionTimer.current);
    const requestId = rid();
    mentionReq.current = requestId;
    mentionTimer.current = window.setTimeout(() => {
      send({ kind: 'mentionSearch', requestId, query });
    }, 150);
  };

  // Both files and sessions insert as `@label`: the CLI resolves an @name that matches a live
  // session (2.1.232) and fires SendMessage on submit; a file stays a plain @path reference.
  const pickMention = (item: MentionItem) => {
    if (!mention) return;
    const el = ref.current;
    const label = item.label;
    setText((prev) => {
      const end = mention.start + 1 + mention.query.length;
      const next = `${prev.slice(0, mention.start)}@${label} ${prev.slice(end)}`;
      const pos = mention.start + 1 + label.length + 1;
      requestAnimationFrame(() => {
        if (el) {
          el.focus();
          el.selectionStart = el.selectionEnd = pos;
        }
      });
      return next;
    });
    setMention(null);
    setMentionItems([]);
  };

  // Host results for the @-mention (only the most recent request is applied).
  useEffect(() => {
    const h = (e: MessageEvent) => {
      const m = e.data;
      if (m?.kind === 'mentionResults' && m.requestId === mentionReq.current) {
        setMentionItems(m.items ?? []);
        setMentionIdx(0);
      }
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, []);

  const mentionOpen = mention !== null && mentionItems.length > 0;

  const canSend = !disabled && !correcting && (!!text.trim() || images.length > 0);

  return (
    <div className="composer">
      {images.length > 0 && (
        <div className="attachments">
          {images.map((img) => (
            <div className="attachment" key={img.id}>
              <button
                type="button"
                className="attachment-thumb"
                title={t('attach.view')}
                onClick={() => openImage(img.url)}
              >
                <img src={img.url} alt="" />
              </button>
              <button
                type="button"
                className="attachment-remove"
                title={t('attach.remove')}
                onClick={() => setImages((prev) => prev.filter((x) => x.id !== img.id))}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      {mentionOpen && (
        <div className="slash-menu mention-menu">
          {mentionItems.map((it, i) => (
            <button
              type="button"
              key={`${it.kind}:${it.label}`}
              className={`slash-item ${i === mentionIdx ? 'active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                pickMention(it);
              }}
            >
              <span className={`mention-kind mention-kind-${it.kind}`} aria-hidden>
                {it.kind === 'session' ? '◆' : '📄'}
              </span>
              @{it.label}
            </button>
          ))}
        </div>
      )}
      {slashOpen && (
        <div className="slash-menu">
          {slashMatches.map((c, i) => (
            <button
              type="button"
              key={c}
              className={`slash-item ${i === slashIdx ? 'active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                pickSlash(c);
              }}
            >
              /{c}
            </button>
          ))}
        </div>
      )}
      <div className="composer-row">
        <div
          className="composer-input-wrap"
          onMouseDown={(e) => {
            // Click on the empty area (below the text): keeps the focus in the textarea.
            if (e.target !== ref.current && !correcting) {
              e.preventDefault();
              const el = ref.current;
              if (el) {
                el.focus();
                const end = el.value.length;
                el.setSelectionRange(end, end);
              }
            }
          }}
        >
          <pre className="composer-highlight" ref={hlRef} aria-hidden="true" />
          {connecting && (
            <div className="voice-connecting" role="status">
              <span className="voice-spinner" aria-hidden="true" />
              <span>{t('voice.connecting')}</span>
            </div>
          )}
          <textarea
            ref={ref}
            className="composer-input"
            placeholder={
              correcting ? t('voice.correcting') : connecting ? t('voice.connecting') : t('composer.placeholder')
            }
            value={text}
            disabled={disabled}
            readOnly={correcting}
            rows={2}
            onChange={(e) => {
              if (recordingRef.current) stopVoice(); // digitou: encerra o ditado na hora
              const val = e.target.value;
              const caret = e.target.selectionStart ?? val.length;
              setText(val);
              setSlashDismissed(false);
              setSlashIdx(0);
              if (spellMenu) setSpellMenu(null);
              detectMention(val, caret);
            }}
            onClick={(e) => openSpellAt(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={onKey}
            onPaste={onPaste}
            onScroll={() => {
              syncScroll();
              if (spellMenu) setSpellMenu(null);
            }}
          />
        </div>
        <div className="composer-side">
          <Tooltip
            text={
              correcting
                ? t('voice.correcting')
                : connecting
                  ? t('voice.connecting')
                  : recording
                    ? t('voice.stop')
                    : t('voice.start')
            }
          >
            <button
              type="button"
              className={`composer-side-btn voice ${recording ? 'recording' : ''} ${correcting ? 'correcting' : ''} ${connecting ? 'connecting' : ''}`}
              onClick={toggleVoice}
              disabled={disabled || correcting}
              aria-pressed={recording}
            >
              {correcting || connecting ? (
                <span className="voice-spinner" aria-hidden="true" />
              ) : recording ? (
                <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" />
                </svg>
              ) : (
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="9" y="2" width="6" height="11" rx="3" />
                  <path d="M5 10a7 7 0 0 0 14 0" />
                  <line x1="12" y1="17" x2="12" y2="21" />
                  <line x1="8" y1="21" x2="16" y2="21" />
                </svg>
              )}
            </button>
          </Tooltip>
          {onVoiceDict && (
            <Tooltip text={t('voicedict.open')}>
              <button
                type="button"
                className="composer-side-btn voicedict-btn"
                onClick={onVoiceDict}
                aria-label={t('voicedict.open')}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M4 5a2 2 0 0 1 2-2h13v18H6a2 2 0 0 1-2-2z" />
                  <line x1="9" y1="7" x2="15" y2="7" />
                  <line x1="9" y1="11" x2="15" y2="11" />
                </svg>
              </button>
            </Tooltip>
          )}
          {onCredentials && (
            <Tooltip text={t('creds.open')}>
              <button
                type="button"
                className="composer-side-btn creds-btn"
                onClick={onCredentials}
                aria-label={t('creds.open')}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="11" width="18" height="11" rx="2" />
                  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                </svg>
              </button>
            </Tooltip>
          )}
          {onRemoteControl && (() => {
            // Falha não é "desligado": o indicador fica, e o clique é reconectar.
            const label = remoteLabel(t, remoteActive, remotePhase);
            return (
            <Tooltip text={label}>
              <button
                type="button"
                className={`composer-side-btn remote-btn${remoteActive ? ' on' : ''}${
                  remotePhase === 'connecting' ? ' connecting' : ''
                }${remotePhase === 'failed' || remotePhase === 'offline' ? ' failed' : ''}${
                  remotePhase === 'cloud' ? ' cloud' : ''
                }`}
                onClick={onRemoteControl}
                // Ligado, o botão continua clicável: é o desligar (toggle).
                disabled={!remoteActive && (disabled || !canRemoteControl)}
                aria-pressed={remoteActive}
                aria-label={label}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="7" y="2" width="10" height="20" rx="2" />
                  <line x1="11" y1="18" x2="13" y2="18" />
                </svg>
              </button>
            </Tooltip>
            );
          })()}
          <SlashMenu t={t} commands={slashCommands} meta={slashMeta} busy={slashBusy} onPick={pickSlash} />
          <Tooltip text={allExpanded ? t('composer.collapseAll') : t('composer.expandAll')}>
            <button
              type="button"
              className={`composer-side-btn ${allExpanded ? 'on' : ''}`}
              onClick={onToggleExpandAll}
            >
              {allExpanded ? '⏶' : '⏷'}
            </button>
          </Tooltip>
          {busy ? (
            <button type="button" className="btn stop" onClick={onStop}>
              {t('composer.stop')}
            </button>
          ) : (
            <button type="button" className="btn send" onClick={submit} disabled={!canSend}>
              {t('composer.send')}
            </button>
          )}
        </div>
      </div>
      {spellMenu && (
        <SpellDropdown
          t={t}
          word={spellMenu.word}
          sug={spellMenu.sug ?? { pt: [], en: [] }}
          loading={spellMenu.sug === null}
          left={spellMenu.left}
          top={spellMenu.top}
          anchorTop={spellMenu.anchorTop}
          onPick={applySpell}
          onAdd={addSpell}
          onIgnore={ignoreSpell}
          onClose={() => setSpellMenu(null)}
        />
      )}
    </div>
  );
});

/** O que o botão diz é o que se sabe da conexão — nunca "ligado" por otimismo. */
function remoteLabel(
  t: Translator,
  active?: boolean,
  phase?: 'connecting' | 'active' | 'failed' | 'cloud' | 'offline',
): string {
  if (phase === 'failed') return t('remote.failed');
  if (phase === 'offline') return t('remote.offline');
  if (phase === 'cloud') return t('remote.cloud');
  if (phase === 'connecting') return t('remote.connecting');
  return active ? t('remote.active') : t('remote.publish');
}

function fileUriToPath(uri: string): string {
  try {
    let p = decodeURIComponent(uri.replace(/^file:\/\//, ''));
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1).replace(/\//g, '\\'); // /C:/x -> C:\x
    return p;
  } catch {
    return uri;
  }
}

// The drag carries files (from the OS or the editor's explorer), not dragged text.
function isFileDrag(dt: DataTransfer | null): dt is DataTransfer {
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  return types.some((t) => /^(files|text\/uri-list|application\/vnd\.code\.uri-list|codefiles|resourceurls)$/i.test(t));
}

// The paths a drag exposes by itself: Electron's File.path, VS Code's explorer lists, uri-lists.
function droppedPaths(dt: DataTransfer): string[] {
  const out: string[] = [];
  for (const f of Array.from(dt.files || [])) {
    const p = (f as unknown as { path?: string }).path;
    if (p) out.push(p);
  }
  if (out.length) return out;
  const json = (type: string): string[] => {
    try {
      const v = JSON.parse(dt.getData(type) || '[]');
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  out.push(...json('codefiles'));
  if (out.length) return out;
  const uris = [
    ...dt.getData('application/vnd.code.uri-list').split('\n'),
    ...dt.getData('text/uri-list').split('\n'),
    ...json('resourceurls'),
  ];
  for (const line of uris.map((s) => s.trim())) {
    if (line.startsWith('file:') && !out.includes(fileUriToPath(line))) out.push(fileUriToPath(line));
  }
  return out;
}

// A dropped file's content for the host to save, when the drag hid its path. Over the limit
// only the name goes: a host that can recover the path still can, and none copies it.
const DROP_MAX_BYTES = 50 * 1024 * 1024;
function readDropped(f: File): Promise<DroppedFile> {
  if (f.size > DROP_MAX_BYTES) return Promise.resolve({ name: f.name });
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      const comma = url.indexOf(',');
      resolve({ name: f.name, data: comma >= 0 ? url.slice(comma + 1) : '' });
    };
    reader.onerror = () => resolve({ name: f.name });
    reader.readAsDataURL(f);
  });
}

import { parseCoords } from '../../lib/geo';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  createEvent,
  deleteDraft,
  displayState,
  eventState,
  publishEvent,
  scheduleEvent,
  setResultsEnabled,
  saveCourseFiles,
  sameContent,
  saveEvent,
  unpublishEvent,
  watchEvent,
  watchBuild,
} from '../../lib/firebase/events';
import { CATEGORIES } from '../../lib/categories';
import { deleteCourseFiles, uploadCourseFile, MAX_PDF_BYTES } from '../../lib/firebase/course-files';
import { displayUrl } from '../../lib/firebase/image-bank';
import { loadLinkTargets, type LinkTarget } from '../../lib/firebase/link-targets';
import { loadMembers, toPublisher, type Member } from '../../lib/firebase/members';
import { toPreview } from '../../lib/preview';
import { addDays, dayKey, formatTime, fromStockholmInput, isWeekend, toStockholmInput } from '../../lib/time';
import { EVENT_TYPES, MAX_COURSE_FILES, MAX_IMAGE_ALT, type EventContent, type EventImage, type EventRecord } from '../../types/event';
import type { ImageBankItem } from '../../types/image';
import { canPublish, canViewEvents, type Session } from '../../types/user';
import EventDetail from '../EventDetail';
import AdminGate, { AdminPanel } from './AdminGate';
import { ActionButton, Field, INPUT, QuickButton } from './AdminUi';
import BuildStatus from './BuildStatus';
import ImagePicker from './ImagePicker';
import LocationPicker from './LocationPicker';
import PlacesEditor, { IconSelect } from './PlacesEditor';
import { PLACE_ICON_LABELS } from '../../lib/place-icons';
import MarkdownField from './MarkdownField';
import StatusBadge, { StatusLabel } from './StatusBadge';
import NotifyToggle from '../NotifyToggle';

export default function EventEditor() {
  return (
    <AdminGate allowed={canViewEvents} requirement="publicerare, styrelse eller superadmin">
      {(session) => <Editor session={session} />}
    </AdminGate>
  );
}

/** '22 okt 18:30' i svensk tid */
function formatSchedule(d: Date): string {
  return d.toLocaleString('sv-SE', { timeZone: 'Europe/Stockholm', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Nytt event: nästa tisdagsträning, banorna ute till söndag lunch */
function newEventContent(uid: string): EventContent {
  const today = dayKey(new Date());
  let tuesday = addDays(today, 1);
  while (new Date(`${tuesday}T12:00:00Z`).getUTCDay() !== 2) tuesday = addDays(tuesday, 1);
  return {
    type: 'training',
    title: '',
    startsAt: fromStockholmInput(`${tuesday}T17:00`),
    endsAt: fromStockholmInput(`${addDays(tuesday, 5)}T12:00`),
    location: { name: '', mapUrl: '', coords: '', icon: 'start', places: [] },
    body: '',
    courseSetter: '',
    livelox: '',
    courseFiles: [],
    image: null,
    // Förvalt är den som skapar eventet; kan bytas eller tas bort i editorn
    publisher: uid,
    rsvpEnabled: false,
    pinned: false,
  };
}

const contentOf = (r: EventRecord): EventContent => ({
  type: r.type,
  title: r.title,
  startsAt: r.startsAt,
  endsAt: r.endsAt,
  location: r.location,
  body: r.body,
  courseSetter: r.courseSetter,
  livelox: r.livelox,
  courseFiles: r.courseFiles,
  image: r.image,
  publisher: r.publisher,
  rsvpEnabled: r.rsvpEnabled,
  pinned: r.pinned,
});

/** Huvudbild från en bildbankspost; alt-texten förifylls med beskrivningen (annars namnet) */
const eventImageFrom = (img: ImageBankItem): EventImage => ({
  imageId: img.id,
  url: img.webUrl,
  thumbnailUrl: img.thumbnailUrl,
  alt: (img.description.trim() || img.name.trim()).slice(0, MAX_IMAGE_ALT),
});

/** Hopfällbar del av formuläret. Innehållet monteras först när delen är öppen (kartan behöver synlig yta). */
function Section({ title, defaultOpen = false, children }: { title: string; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="flex flex-col gap-5 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-center justify-between border-0 bg-transparent p-0 text-left font-display text-lg font-bold text-ink"
      >
        {title}
        <span aria-hidden="true" className="text-muted">{open ? '−' : '+'}</span>
      </button>
      {open && children}
    </section>
  );
}

type Message = { kind: 'ok' | 'error'; text: string } | null;

function Editor({ session }: { session: Session }) {
  // Banläggare (utan publicerarbehörighet) får bara ändra banor; övriga fält är skrivskyddade (beslut 0006)
  const courseOnly = !canPublish(session.permissions);
  const initialId = new URLSearchParams(location.search).get('id');
  const [id, setId] = useState<string | null>(initialId);
  const [record, setRecord] = useState<EventRecord | null | undefined>(initialId ? undefined : null);
  const [draft, setDraft] = useState<EventContent | null>(initialId ? null : newEventContent(session.uid));
  const [saved, setSaved] = useState<EventContent | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<Message>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Platsen som klick på kartan flyttar: 'main' eller 'p0', 'p1'… för extra platser
  const [activePlace, setActivePlace] = useState('main');
  const [tab, setTab] = useState<'edit' | 'preview'>('edit');
  const [imagePicker, setImagePicker] = useState(false);
  const loaded = useRef(false);
  // Filer som laddats upp i den här vyn men kanske aldrig sparats på eventet (hook: måste ligga före tidiga return)
  const uploadedPaths = useRef(new Set<string>());
  const fileInput = useRef<HTMLInputElement>(null);
  // Kuvertet vid "Publicerat av" (hooks före tidiga return). `notified` minns vem som redan fått meddelandet så att
  // flera sparningar i rad inte skickar om det.
  const [notifyPublisher, setNotifyPublisher] = useState(true);
  const notified = useRef<string | null>(null);
  const [targets, setTargets] = useState<LinkTarget[] | null>(null);
  useEffect(() => {
    loadLinkTargets().then(setTargets).catch(() => setTargets([]));
  }, []);
  // Medlemmar att välja som "Publicerat av" (banläggare saknar den ändå eftersom de inte ändrar innehållet)
  const [members, setMembers] = useState<Member[] | null>(null);
  useEffect(() => {
    loadMembers().then(setMembers).catch(() => setMembers([]));
  }, []);

  useEffect(() => {
    if (!id) return;
    return watchEvent(
      id,
      (r) => {
        setRecord(r);
        if (!r) return;
        setSaved(contentOf(r));
        // Fyll formuläret första gången; senare uppdateringar (egna sparningar) får inte skriva över pågående ändringar
        if (!loaded.current) {
          loaded.current = true;
          setDraft(contentOf(r));
        }
      },
      () => setMessage({ kind: 'error', text: 'Kunde inte läsa eventet.' }),
    );
  }, [id]);

  const [lastBuild, setLastBuild] = useState<Date | null>(null);
  // Banläggare får inte läsa meta/build
  useEffect(() => (courseOnly ? undefined : watchBuild((b) => setLastBuild(b.lastBuildAt))), [courseOnly]);

  const dirty = !!draft && (!saved || !sameContent(draft, saved));

  // Banor som laddats upp men aldrig sparats raderas när man lämnar sidan (bästa försök: webbläsaren kan avbryta anropet)
  const savedRef = useRef<EventRecord | null | undefined>(null);
  savedRef.current = record;
  useEffect(() => {
    const cleanup = () => {
      const r = savedRef.current;
      const referenced = new Set([
        ...(r?.courseFiles ?? []).map((f) => f.storagePath),
        ...(r?.published?.courseFiles ?? []).map((f) => f.storagePath),
      ]);
      const orphans = [...uploadedPaths.current].filter((p) => !referenced.has(p));
      if (orphans.length > 0) void deleteCourseFiles(orphans);
    };
    window.addEventListener('pagehide', cleanup);
    return () => window.removeEventListener('pagehide', cleanup);
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // Schemalagd publicering (beslut 0016): Function `publishScheduled` publicerar utkastet som det ser ut då.
  // Hooks måste ligga före de tidiga return nedan (annars React-fel 310).
  const [scheduleInput, setScheduleInput] = useState('');
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const scheduleRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (record?.publishAt) setScheduleInput(toStockholmInput(record.publishAt));
  }, [record?.publishAt]);
  // Stäng schemaläggningsrutan vid klick utanför eller Escape
  useEffect(() => {
    if (!scheduleOpen) return;
    const onDown = (e: MouseEvent) => {
      if (scheduleRef.current && !scheduleRef.current.contains(e.target as Node)) setScheduleOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setScheduleOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [scheduleOpen]);

  const preview = useMemo(
    () => (draft ? toPreview(draft, record?.slug ?? null, toPublisher(members, draft.publisher)) : null),
    [draft, record?.slug, members],
  );

  if (record === undefined || !draft || !preview) {
    return <AdminPanel><p className="text-muted">Laddar…</p></AdminPanel>;
  }
  if (courseOnly && !id) {
    return (
      <AdminPanel>
        <p>Banläggare kan inte skapa events. <a href="/admin/events" className="font-semibold text-accent">Till alla events</a></p>
      </AdminPanel>
    );
  }
  if (id && record === null) {
    return (
      <AdminPanel>
        <p>Eventet finns inte (kanske raderat). <a href="/admin/events" className="font-semibold text-accent">Till alla events</a></p>
      </AdminPanel>
    );
  }

  const state = record ? displayState(record, draft) : 'draft';
  // Läget utan schemaläggning: styr texterna på knapparna (publicera/ändringar)
  const baseState = record ? eventState(record, draft) : 'draft';
  const isPublished = record?.status === 'published';
  const neverPublished = !record?.publishedAt;
  // Delning först när bygget som innehåller publiceringen är live (annars cachar Facebook en tom förhandsvisning)
  const siteReady = !!record?.publishedAt && !!lastBuild && lastBuild > record.publishedAt;
  const problem = !draft.title.trim()
    ? 'Ge eventet en titel.'
    : draft.endsAt < draft.startsAt
      ? 'Slutet kan inte vara före starten.'
      : null;

  const update = (patch: Partial<EventContent>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d));
    setMessage(null);
  };

  /** Slutet följer med när starten flyttas (behåller längden), så att ett endagsevent inte blir flerdagars. */
  const changeStart = (startsAt: Date) => {
    setDraft((d) => {
      if (!d) return d;
      const length = Math.max(0, d.endsAt.getTime() - d.startsAt.getTime());
      return { ...d, startsAt, endsAt: new Date(startsAt.getTime() + length) };
    });
    setMessage(null);
  };

  async function run(label: string, action: () => Promise<string>) {
    setBusy(label);
    setMessage(null);
    try {
      setMessage({ kind: 'ok', text: await action() });
    } catch (err) {
      console.error(err);
      setMessage({ kind: 'error', text: 'Det gick inte att spara. Kontrollera uppkopplingen och försök igen.' });
    } finally {
      setBusy(null);
    }
  }

  /**
   * Raderar ur Storage de banfiler som varken utkastet eller den publicerade versionen längre pekar på.
   * Anropas efter lyckad sparning med de listor som nu gäller; filer som den publicerade versionen fortfarande
   * visar behålls tills den ändrats (publicera ändringar).
   */
  async function removeUnusedCourseFiles(keep: { storagePath: string }[]) {
    const kept = new Set(keep.map((f) => f.storagePath));
    const candidates = new Set<string>([
      ...(record?.courseFiles ?? []).map((f) => f.storagePath),
      ...(record?.published?.courseFiles ?? []).map((f) => f.storagePath),
      ...uploadedPaths.current,
    ]);
    const unused = [...candidates].filter((p) => !kept.has(p));
    if (unused.length === 0) return;
    await deleteCourseFiles(unused);
    unused.forEach((p) => uploadedPaths.current.delete(p));
  }

  /** Sparar utkastet; skapar eventet första gången. Returnerar id. */
  async function persist(content: EventContent): Promise<string> {
    if (id) {
      await saveEvent(id, content, session.uid);
      await noticeNewPublisher(id, content);
      return id;
    }
    const newId = await createEvent(content, session.uid);
    setId(newId);
    history.replaceState(null, '', `?id=${newId}`);
    await noticeNewPublisher(newId, content);
    return newId;
  }

  /** Kuvertet: den som pekas ut som "Publicerat av" (och inte är en själv) får ett meddelande efter lyckad sparning */
  async function noticeNewPublisher(eventId: string, content: EventContent) {
    const to = content.publisher;
    if (!notifyPublisher || !to || to === session.uid || to === (notified.current ?? record?.publisher ?? null)) return;
    notified.current = to;
    const { sendNotices } = await import('../../lib/firebase/messages');
    await sendNotices(session.uid, {
      recipients: [to],
      text: `Du är angiven som ansvarig (publicerat av) för eventet "${content.title.trim() || 'Namnlöst event'}".`,
      link: `/admin/event?id=${eventId}`,
    });
  }

  function moveCourseFile(i: number, delta: -1 | 1) {
    if (!draft) return;
    const list = [...draft.courseFiles];
    [list[i], list[i + delta]] = [list[i + delta], list[i]];
    update({ courseFiles: list });
  }

  const onUploadFiles = (files: FileList | null) => {
    const list = Array.from(files ?? []);
    if (list.length === 0) return;
    const tooMany = draft.courseFiles.length + list.length > MAX_COURSE_FILES;
    const bad = list.find((f) => f.type !== 'application/pdf' || f.size > MAX_PDF_BYTES);
    if (tooMany || bad) {
      setMessage({
        kind: 'error',
        text: tooMany ? `Max ${MAX_COURSE_FILES} banor per event.` : `${bad!.name}: bara PDF-filer, högst ${MAX_PDF_BYTES / 1024 / 1024} MB.`,
      });
      return;
    }
    return run('upload', async () => {
      const eventId = id ?? (await persist(draft));
      const uploaded = [];
      for (const f of list) {
        const up = await uploadCourseFile(eventId, f);
        uploadedPaths.current.add(up.storagePath);
        uploaded.push(up);
      }
      update({ courseFiles: [...draft.courseFiles, ...uploaded] });
      return courseOnly ? 'Uppladdat. Spara banorna för att behålla dem.' : 'Uppladdat. Spara utkastet för att behålla banorna.';
    });
  };

  const onSave = () => run('save', async () => {
    if (courseOnly) {
      await saveCourseFiles(id!, record!.status, draft.courseFiles, session.uid);
      await removeUnusedCourseFiles(draft.courseFiles);
      return record!.status === 'published'
        ? 'Sparat. Banorna syns på sajten efter nästa ombyggnad.'
        : 'Sparat. Banorna syns på sajten när eventet publicerats.';
    }
    await persist(draft);
    await removeUnusedCourseFiles([...draft.courseFiles, ...(record?.published?.courseFiles ?? [])]);
    return isPublished ? 'Sparat som utkast. Besökarna ser den publicerade versionen tills du publicerar ändringarna.' : 'Sparat.';
  });

  const onPublish = () => run('publish', async () => {
    const eventId = id ?? (await persist(draft));
    await publishEvent(eventId, record?.slug ?? null, draft, session.uid);
    await removeUnusedCourseFiles(draft.courseFiles);
    return 'Publicerat! Ändringen syns på sajten efter nästa ombyggnad.';
  });

  const onUnpublish = () => run('unpublish', async () => {
    await unpublishEvent(id!, session.uid);
    return 'Avpublicerat. Eventet försvinner från sajten vid nästa ombyggnad.';
  });


  const scheduleAt = scheduleInput ? fromStockholmInput(scheduleInput) : null;
  const scheduleProblem =
    !scheduleAt || Number.isNaN(scheduleAt.getTime()) ? 'Välj datum och tid.' : scheduleAt.getTime() < Date.now() + 60_000 ? 'Tiden måste ligga i framtiden.' : '';

  const onSchedule = () => run('schedule', async () => {
    const eventId = id ?? (await persist(draft));
    if (id && dirty) await persist(draft);
    // Den publicerade versionen är live tills schemat slår till: behåll dess banfiler
    await removeUnusedCourseFiles([...draft.courseFiles, ...(record?.published?.courseFiles ?? [])]);
    await scheduleEvent(eventId, scheduleAt!, session.uid);
    setScheduleOpen(false);
    return `Schemalagt. Utkastet publiceras ${formatSchedule(scheduleAt!)} (kontrolleras var 15:e minut, sedan 1–2 min ombyggnad).`;
  });

  const onCancelSchedule = () => run('unschedule', async () => {
    await scheduleEvent(id!, null, session.uid);
    setScheduleInput('');
    setScheduleOpen(false);
    return 'Schemaläggningen är avbruten.';
  });

  async function onDelete() {
    setBusy('delete');
    try {
      await deleteDraft(id!);
      await deleteCourseFiles([...(record?.courseFiles ?? []).map((f) => f.storagePath), ...uploadedPaths.current]);
      location.href = '/admin/events';
    } catch {
      setBusy(null);
      setMessage({ kind: 'error', text: 'Kunde inte radera utkastet.' });
    }
  }

  const publishLabel = baseState === 'live' && !dirty ? 'Publicerad' : isPublished ? 'Publicera ändringar' : 'Publicera';

  return (
    <div className="flex flex-col gap-5">
      {/* Åtgärder */}
      <div className="z-30 flex flex-wrap sm:sticky sm:top-2 items-center gap-3 rounded-[22px] bg-white/95 px-5 py-3.5 shadow-card backdrop-blur">
        <a href="/admin/events" className="text-sm font-semibold text-muted no-underline hover:text-accent">← Alla events</a>
        <StatusLabel state={state} />
        <span className="text-[13px] text-subtle">
          {dirty ? 'Osparade ändringar' : record?.updatedAt ? `Sparad ${formatTime(record.updatedAt.toISOString())}` : ''}
        </span>
        <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
          {isPublished && record?.slug && (
            <a href={`/event/${record.slug}`} target="_blank" rel="noopener" className="px-2 text-sm font-semibold text-accent no-underline hover:underline">
              Visa på sajten ↗
            </a>
          )}
          {!courseOnly && isPublished && record?.slug && (
            siteReady ? (
              <a
                href={`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(`${location.origin}/event/${record.slug}`)}`}
                target="_blank"
                rel="noopener"
                className="px-2 text-sm font-semibold text-accent no-underline hover:underline"
              >
                Dela på Facebook ↗
              </a>
            ) : (
              <span className="px-2 text-[13px] text-subtle">Delning aktiveras när sajten är uppdaterad</span>
            )
          )}
          {!courseOnly && <BuildStatus />}
          {!courseOnly && isPublished && (
            <ActionButton onClick={onUnpublish} disabled={!!busy} busy={busy === 'unpublish'}>Avpublicera</ActionButton>
          )}
          {courseOnly ? (
            <ActionButton primary onClick={onSave} disabled={!!busy || !dirty} busy={busy === 'save'}>
              Spara banor
            </ActionButton>
          ) : (
            <>
              <ActionButton onClick={onSave} disabled={!!busy || !dirty || !!problem} busy={busy === 'save'}>
                Spara utkast
              </ActionButton>
              {/* Delad knapp: Publicera till vänster, kalenderikon (schemalägg) till höger */}
              <div ref={scheduleRef} className="relative inline-flex rounded-full bg-accent text-white shadow-[0_8px_18px_-8px_#8A4B9E]">
                <button
                  type="button"
                  onClick={onPublish}
                  disabled={!!busy || !!problem || (baseState === 'live' && !dirty)}
                  className="cursor-pointer rounded-l-full py-2.5 pr-4 pl-5 text-sm font-semibold hover:brightness-110 disabled:cursor-default disabled:opacity-45"
                >
                  {busy === 'publish' ? 'Vänta…' : publishLabel}
                </button>
                <button
                  type="button"
                  onClick={() => setScheduleOpen((o) => !o)}
                  aria-label={record?.publishAt ? `Schemalagd ${formatSchedule(record.publishAt)}. Ändra eller avbryt` : 'Schemalägg publicering'}
                  aria-expanded={scheduleOpen}
                  title={record?.publishAt ? `Schemalagd ${formatSchedule(record.publishAt)}` : 'Schemalägg publicering'}
                  className="relative cursor-pointer rounded-r-full border-l border-white/40 py-2.5 pr-4 pl-3.5 hover:brightness-110"
                >
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="4.5" width="18" height="16.5" rx="3" />
                    <path d="M3 9.5h18M8 2.5v4M16 2.5v4" />
                  </svg>
                  {record?.publishAt && <span className="absolute top-1.5 right-2 h-2 w-2 rounded-full bg-[#F9D932] ring-2 ring-accent" />}
                </button>

                {scheduleOpen && (
                  <div role="dialog" aria-label="Schemalägg publicering" className="absolute top-full right-0 z-40 mt-2 flex w-[min(320px,calc(100vw-2rem))] flex-col gap-3 rounded-[22px] bg-white p-4 text-ink shadow-card ring-1 ring-ink/10">
                    <Field
                      label="Publicera automatiskt"
                      htmlFor="schedule"
                      hint={
                        record?.publishAt
                          ? `Publiceras ${formatSchedule(record.publishAt)}. Det är utkastet som det ser ut då som publiceras.`
                          : 'Svensk tid. Kontrolleras var 15:e minut, sedan 1–2 min ombyggnad.'
                      }
                    >
                      <input id="schedule" type="datetime-local" value={scheduleInput} onChange={(e) => setScheduleInput(e.target.value)} className={INPUT} />
                    </Field>
                    {scheduleProblem && scheduleInput && <span className="text-[13px] text-[#8A2B2B]">{scheduleProblem}</span>}
                    <div className="flex flex-wrap gap-2">
                      <ActionButton primary onClick={onSchedule} disabled={!!busy || !!problem || !!scheduleProblem} busy={busy === 'schedule'}>
                        {record?.publishAt ? 'Ändra tid' : 'Schemalägg'}
                      </ActionButton>
                      {record?.publishAt && (
                        <ActionButton onClick={onCancelSchedule} disabled={!!busy} busy={busy === 'unschedule'}>Avbryt schemaläggning</ActionButton>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
        {(message || (problem && !courseOnly)) && (
          <p
            role={message?.kind === 'error' ? 'alert' : 'status'}
            className={`m-0 w-full rounded-2xl px-4 py-2.5 text-sm ${
              message?.kind === 'ok' ? 'bg-[#E3F0DC] text-[#2F5A2B]' : message ? 'bg-[#FBEAEA] text-[#8A2B2B]' : 'bg-period text-muted'
            }`}
          >
            {message?.text ?? problem}
          </p>
        )}
      </div>

      {id && record && (record.resultsEnabled || !courseOnly) && (
        <div className="flex flex-wrap items-center gap-4 rounded-[22px] bg-white px-5 py-3.5 shadow-card">
          {!courseOnly && (
            <label className="flex items-center gap-3 text-[15px] font-semibold">
              <input
                type="checkbox"
                checked={record.resultsEnabled}
                disabled={!!busy}
                onChange={(e) => void run('results', async () => {
                  await setResultsEnabled(id, e.target.checked, session.uid);
                  return e.target.checked ? 'Resultat är påslaget för det här eventet.' : 'Resultat är avstängt.';
                })}
                className="h-5 w-5 accent-[#8A4B9E]"
              />
              Resultat på den här träningen
            </label>
          )}
          {record.resultsEnabled && (
            <a href={`/admin/resultat?event=${id}`} className="text-sm font-semibold text-accent no-underline hover:underline">
              Öppna startlista och resultat →
            </a>
          )}
        </div>
      )}

      <div className="flex gap-2 lg:hidden" role="tablist">
        {(['edit', 'preview'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`flex-1 cursor-pointer rounded-full py-2.5 text-sm font-semibold shadow-chip ${tab === t ? 'bg-ink text-white' : 'bg-white text-ink'}`}
          >
            {t === 'edit' ? 'Redigera' : 'Förhandsvisa'}
          </button>
        ))}
      </div>

      <div className="grid items-start gap-7 lg:grid-cols-2">
        <AdminPanel className={tab === 'preview' ? 'hidden lg:flex' : ''}>
          <h1 className="m-0 font-display text-[28px] leading-[1.1] font-bold tracking-[-.02em]">
            {id ? 'Redigera event' : 'Nytt event'}
          </h1>

          {courseOnly && (
            <p className="m-0 rounded-2xl bg-period px-4 py-2.5 text-sm text-muted">
              Som banläggare kan du bara ändra banorna. Övrigt är skrivskyddat.
            </p>
          )}
          <Section title="Rubrik och text" defaultOpen>
          <Field label="Typ">
            <div className="flex flex-wrap gap-2">
              {EVENT_TYPES.map((t) => {
                const on = draft.type === t;
                const cat = CATEGORIES[t];
                return (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={on}
                    onClick={() => update({ type: t })}
                    className="cursor-pointer rounded-full border-[1.5px] px-3.5 py-1.5 text-sm font-semibold"
                    style={on ? { color: cat.fg, backgroundColor: cat.bg, borderColor: cat.fg } : { color: '#5F5A72', borderColor: 'rgba(43,40,56,.15)' }}
                  >
                    {cat.label}
                  </button>
                );
              })}
            </div>
          </Field>

          <Field label="Titel" htmlFor="title">
            <input id="title" value={draft.title} onChange={(e) => update({ title: e.target.value })} placeholder="T.ex. Tisdagsträning vecka 17" className={INPUT} />
          </Field>

          <Field
            label="Text"
            htmlFor="body"
            hint="Tom rad ger nytt stycke. Knapparna ovan formaterar, länkar och infogar bilder från bildbanken."
          >
            <MarkdownField id="body" rows={12} value={draft.body} onChange={(body) => update({ body })} targets={targets} allowImages={!courseOnly} />
          </Field>

          <MainImageField
            image={draft.image}
            readOnly={courseOnly}
            onPick={() => setImagePicker(true)}
            onChange={(image) => update({ image })}
          />

          </Section>

          <Section title="Tid och plats" defaultOpen>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Start" htmlFor="start">
              <input
                id="start"
                type="datetime-local"
                value={toStockholmInput(draft.startsAt)}
                onChange={(e) => e.target.value && changeStart(fromStockholmInput(e.target.value))}
                className={INPUT}
              />
            </Field>
            <Field label="Slut" htmlFor="end" hint="För träningar: så länge banorna hänger ute.">
              <input
                id="end"
                type="datetime-local"
                value={toStockholmInput(draft.endsAt)}
                onChange={(e) => e.target.value && update({ endsAt: fromStockholmInput(e.target.value) })}
                className={INPUT}
              />
            </Field>
          </div>
          <div className="-mt-2 flex flex-wrap gap-2">
            <QuickButton onClick={() => {
              let sunday = dayKey(draft.startsAt);
              while (!(isWeekend(sunday) && new Date(`${sunday}T12:00:00Z`).getUTCDay() === 0)) sunday = addDays(sunday, 1);
              update({ endsAt: fromStockholmInput(`${sunday}T12:00`) });
            }}>
              Ute t.o.m. söndag 12:00
            </QuickButton>
            <QuickButton onClick={() => update({ endsAt: new Date(draft.startsAt.getTime() + 60 * 60 * 1000) })}>Slut efter 1 timme</QuickButton>
            <QuickButton onClick={() => update({ endsAt: draft.startsAt })}>Bara en tidpunkt</QuickButton>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Plats" htmlFor="place">
              <input id="place" value={draft.location.name} onChange={(e) => update({ location: { ...draft.location, name: e.target.value } })} placeholder="T.ex. Skidstugan, Humpa" className={INPUT} />
            </Field>
            <Field
              label="Koordinater"
              htmlFor="coords"
              hint={
                !draft.location.coords.trim()
                  ? 'Valfri. Välj platsen på kartan nedan, eller klistra in siffror eller en Google Maps-länk här. Ger karta, körsträcka från Åtvidaberg och länk till Google Maps.'
                  : parseCoords(draft.location.coords)
                    ? 'Kartan och Google Maps-länken visas på eventsidan.'
                    : 'Förstår inte koordinaterna. Skriv t.ex. 58.2025, 16.0015.'
              }
            >
              <input id="coords" value={draft.location.coords} onChange={(e) => update({ location: { ...draft.location, coords: e.target.value } })} placeholder="58.2025, 16.0015" className={INPUT} />
            </Field>
          </div>

          <Field label="Ikon för huvudplatsen" htmlFor="place-icon" hint="Kartan visar vägen hit. Start är triangeln från orienteringskartan; välj Parkering om vägen ska leda till parkeringen.">
            <IconSelect id="place-icon" value={draft.location.icon} onChange={(icon) => update({ location: { ...draft.location, icon } })} />
          </Field>

          </Section>

          <Section title="Karta">
          <LocationPicker
            places={[
              { id: 'main', icon: draft.location.icon, label: draft.location.name.trim() || 'Huvudplats', coords: draft.location.coords },
              ...draft.location.places.map((p, i) => ({ id: `p${i}`, icon: p.icon, label: p.label.trim() || PLACE_ICON_LABELS[p.icon], coords: p.coords })),
            ]}
            activeId={activePlace}
            onActivate={setActivePlace}
            onChange={(id, coords) =>
              update({
                location:
                  id === 'main'
                    ? { ...draft.location, coords }
                    : { ...draft.location, places: draft.location.places.map((p, i) => (`p${i}` === id ? { ...p, coords } : p)) },
              })
            }
          />

          <PlacesEditor
            places={draft.location.places}
            onChange={(places) => update({ location: { ...draft.location, places } })}
            activeId={activePlace}
            onActivate={setActivePlace}
          />

          </Section>

          <Section title="Banor och resultat" defaultOpen={draft.courseFiles.length > 0}>
            <Field label="Livelox-länk" htmlFor="livelox">
              <input id="livelox" type="url" value={draft.livelox} onChange={(e) => update({ livelox: e.target.value })} placeholder="https://www.livelox.com/…" className={INPUT} />
            </Field>

          <Field label="Banor (PDF)" htmlFor="courses" hint={`Högst ${MAX_COURSE_FILES} filer, 10 MB var. Ta bort en bana med knappen; filen raderas från servern när du sparat (en publicerad bana behålls tills ändringen publicerats).`}>
            {draft.courseFiles.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {draft.courseFiles.map((f, i) => (
                  <li key={f.storagePath} className="flex items-center gap-2">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <input
                        aria-label={`Namn på ${f.name}`}
                        value={f.label}
                        onChange={(e) => update({ courseFiles: draft.courseFiles.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })}
                        className={INPUT}
                      />
                      <span className="truncate px-1 text-xs text-muted" title={f.name}>Fil: {f.name}</span>
                    </div>
                    <div className="flex flex-none flex-col">
                      <button
                        type="button"
                        aria-label={`Flytta ${f.label || f.name} uppåt`}
                        disabled={i === 0}
                        onClick={() => moveCourseFile(i, -1)}
                        className="cursor-pointer rounded-full px-2 py-1 text-sm font-semibold text-muted hover:text-accent disabled:cursor-default disabled:opacity-30"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        aria-label={`Flytta ${f.label || f.name} nedåt`}
                        disabled={i === draft.courseFiles.length - 1}
                        onClick={() => moveCourseFile(i, 1)}
                        className="cursor-pointer rounded-full px-2 py-1 text-sm font-semibold text-muted hover:text-accent disabled:cursor-default disabled:opacity-30"
                      >
                        ↓
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => update({ courseFiles: draft.courseFiles.filter((_, j) => j !== i) })}
                      className="flex-none cursor-pointer rounded-full px-3 py-2 text-sm font-semibold text-[#A33A3A] hover:underline"
                    >
                      Ta bort
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <input
              id="courses"
              ref={fileInput}
              type="file"
              accept="application/pdf"
              multiple
              disabled={!!busy}
              onChange={(e) => {
                onUploadFiles(e.target.files);
                e.target.value = '';
              }}
              className="sr-only"
            />
            <div>
              <ActionButton onClick={() => fileInput.current?.click()} disabled={!!busy} busy={busy === 'upload'}>Välj filer</ActionButton>
            </div>
          </Field>

          </Section>

          <Section title="Inställningar">
            <Field label="Ansvarig" htmlFor="setter" hint="Banläggare, mötesansvarig eller liknande.">
              <input id="setter" value={draft.courseSetter} onChange={(e) => update({ courseSetter: e.target.value })} className={INPUT} />
            </Field>
          <Field
            label="Publicerat av"
            htmlFor="publisher"
            hint="Visas som liten profilbild och namn på eventet. Bara medlemmar som godkänt policyn och inte dolt sitt namn visas för besökare."
          >
            <div className="flex items-center gap-2">
            <select
              id="publisher"
              value={draft.publisher ?? ''}
              disabled={courseOnly}
              onChange={(e) => update({ publisher: e.target.value || null })}
              className={INPUT}
            >
              <option value="">Ingen</option>
              {/* Valet finns kvar även om personen inte längre är medlem, så att det inte tappas vid sparning */}
              {draft.publisher && !members?.some((m) => m.uid === draft.publisher) && <option value={draft.publisher}>(okänd medlem)</option>}
              {(members ?? []).map((m) => (
                <option key={m.uid} value={m.uid}>
                  {m.displayName}
                  {m.publicName ? '' : ' (visas inte publikt)'}
                </option>
              ))}
            </select>
            {!courseOnly && draft.publisher && draft.publisher !== session.uid && (
              <NotifyToggle
                enabled={notifyPublisher}
                onChange={setNotifyPublisher}
                summary={`${members?.find((m) => m.uid === draft.publisher)?.displayName ?? 'Personen'} får ett meddelande när du sparar.`}
              />
            )}
            </div>
          </Field>

          <label className="flex items-start gap-3 text-[15px] font-semibold">
            <input
              type="checkbox"
              checked={draft.rsvpEnabled}
              onChange={(e) => update({ rsvpEnabled: e.target.checked })}
              className="mt-0.5 h-5 w-5 accent-[#8A4B9E]"
            />
            <span>
              Låt inloggade medlemmar svara kommer / kommer kanske / kommer inte
              <span className="block text-[13px] font-normal text-muted">Visas på eventsidan efter att du publicerat.</span>
            </span>
          </label>

          {draft.type === 'info' && (
            <label className="flex items-start gap-3 text-[15px] font-semibold">
              <input
                type="checkbox"
                checked={draft.pinned}
                onChange={(e) => update({ pinned: e.target.checked })}
                className="mt-0.5 h-5 w-5 accent-[#8A4B9E]"
              />
              <span>
                Nåla fast på startsidan
                <span className="block text-[13px] font-normal text-muted">
                  Visas under Aktuellt överst på startsidan från start till slut, sedan försvinner den. Högst tre visas, de som slutar först.
                </span>
              </span>
            </label>
          )}
          </Section>

          {id && neverPublished && !courseOnly && (
            <div className="border-t border-line pt-4">
              {confirmDelete ? (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-sm">Radera utkastet för gott?</span>
                  <ActionButton danger onClick={onDelete} disabled={!!busy} busy={busy === 'delete'}>Ja, radera</ActionButton>
                  <button type="button" onClick={() => setConfirmDelete(false)} className="cursor-pointer text-sm font-semibold text-muted">Avbryt</button>
                </div>
              ) : (
                <button type="button" onClick={() => setConfirmDelete(true)} className="cursor-pointer text-sm font-semibold text-[#A33A3A] hover:underline">
                  Radera utkast
                </button>
              )}
            </div>
          )}
        </AdminPanel>

        <div className={`flex flex-col gap-5 lg:sticky lg:top-28 ${tab === 'edit' ? 'hidden lg:flex' : ''}`}>
          <p className="m-0 text-xs font-semibold tracking-[.12em] text-subtle">FÖRHANDSVISNING – SÅ HÄR SER EVENTSIDAN UT</p>
          <EventDetail event={preview} today={dayKey(new Date())} />
          <p className="m-0 text-xs font-semibold tracking-[.12em] text-subtle">DELNING PÅ FACEBOOK</p>
          <SharePreview title={preview.title} excerpt={preview.excerpt} image={draft.image} />
        </div>
      </div>

      {imagePicker && !courseOnly && (
        <ImagePicker
          title="Välj huvudbild"
          selectedId={draft.image?.imageId}
          onPick={(img) => {
            update({ image: eventImageFrom(img) });
            setImagePicker(false);
          }}
          onClose={() => setImagePicker(false)}
        />
      )}

      <StatusBadge
        state={state}
        detail={
          state === 'scheduled' && record?.publishAt
            ? `Publiceras ${formatSchedule(record.publishAt)}`
            : state === 'changed'
              ? 'Publicera ändringarna för att visa dem för besökare'
              : state === 'draft'
                ? 'Syns inte för besökare'
                : undefined
        }
      />
    </div>
  );
}

/**
 * Huvudbild: förhandsvisning, välj/byt ur bildbanken, alt-text och ta bort. Ligger i fieldset:en som är
 * avstängd för banläggare, så de ser bilden men kan inte ändra den (reglerna nekar det också).
 */
function MainImageField({
  image, readOnly, onPick, onChange,
}: { image: EventImage | null; readOnly: boolean; onPick: () => void; onChange: (image: EventImage | null) => void }) {
  if (readOnly) {
    return (
      <Field label="Huvudbild">
        {image ? (
          <div className="flex flex-col gap-3 rounded-[22px] bg-period p-3 sm:flex-row sm:items-start">
            <img src={displayUrl(image.thumbnailUrl)} alt="" width={800} height={450} className="aspect-[16/9] w-full flex-none rounded-2xl bg-white object-cover sm:w-48" />
            <p className="m-0 min-w-0 flex-1 text-sm text-muted">Alt-text: {image.alt || '(saknas)'}</p>
          </div>
        ) : (
          <p className="m-0 text-sm text-muted">Ingen huvudbild.</p>
        )}
      </Field>
    );
  }
  return (
    <Field
      label="Huvudbild"
      htmlFor={image ? 'image-alt' : undefined}
      hint="Valfri. Visas i eventkortet och när eventet delas på Facebook. Välj en bild ur bildbanken."
    >
      {image ? (
        <div className="flex flex-col gap-3 rounded-[22px] bg-period p-3 sm:flex-row sm:items-start">
          <img
            src={displayUrl(image.thumbnailUrl)}
            alt=""
            width={800}
            height={450}
            className="aspect-[16/9] w-full flex-none rounded-2xl bg-white object-cover sm:w-48"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <label htmlFor="image-alt" className="text-sm font-semibold">Alt-text</label>
            <input
              id="image-alt"
              value={image.alt}
              maxLength={MAX_IMAGE_ALT}
              onChange={(e) => onChange({ ...image, alt: e.target.value })}
              placeholder="Beskriv bilden för den som inte ser den"
              className={INPUT}
            />
            <div className="flex flex-wrap gap-2">
              <QuickButton onClick={onPick}>Byt bild</QuickButton>
              <button
                type="button"
                onClick={() => onChange(null)}
                className="cursor-pointer rounded-full px-3 py-1.5 text-[13px] font-semibold text-[#A33A3A] hover:underline"
              >
                Ta bort bild
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div>
          <ActionButton onClick={onPick}>Välj bild</ActionButton>
        </div>
      )}
    </Field>
  );
}

/** Ungefär som Facebooks länkkort: stor bild ovanför texten när huvudbild finns, annars bara text */
function SharePreview({ title, excerpt, image }: { title: string; excerpt: string; image: EventImage | null }) {
  if (image) {
    return (
      <div className="max-w-[500px] overflow-hidden rounded-lg border border-[#dadde1] bg-[#f0f2f5] font-[system-ui]">
        <img src={displayUrl(image.url)} alt="" width={1200} height={628} className="block aspect-[1.91/1] w-full bg-white object-cover" />
        <div className="min-w-0 border-t border-[#dadde1] p-3">
          <div className="text-xs text-[#65676b] uppercase">okeken.se</div>
          <div className="truncate text-base font-semibold text-[#050505]">{title}</div>
          <div className="line-clamp-2 text-sm text-[#65676b]">{excerpt || 'Första stycket i texten visas här.'}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="flex max-w-[500px] items-center gap-3 overflow-hidden rounded-lg border border-[#dadde1] bg-[#f0f2f5] p-3 font-[system-ui]">
      <img src="/logo.svg" alt="" className="h-16 w-14 flex-none object-contain" />
      <div className="min-w-0">
        <div className="text-xs text-[#65676b] uppercase">okeken.se</div>
        <div className="truncate text-base font-semibold text-[#050505]">{title}</div>
        <div className="line-clamp-2 text-sm text-[#65676b]">{excerpt || 'Första stycket i texten visas här.'}</div>
      </div>
    </div>
  );
}

import { type DragEvent, type FormEvent, useRef, useState } from 'react';
import { ApiError, api, type PackageView, type ProjectListItem } from '../api';
import { useLoader } from '../components/ui';

/**
 * The one-page start: drop in a course ZIP or paste its link, choose whether it is played like a learner, and start.
 * A course is kept as its own project, named after the file or the address. Scanning the same course again makes the
 * new scan the next version of it, so the report says what was fixed. Every other setting lives under "More options".
 */
export function StartPage() {
  const projects = useLoader(() => api.listProjects(), []);
  const limits = useLoader(() => api.packageLimits(), []);
  const [file, setFile] = useState<File>();
  const [url, setUrl] = useState('');
  const [learner, setLearner] = useState(true);
  const [trusted, setTrusted] = useState(false);
  // A ZIP with the same name as a course scanned before: is it a new version of that course? The reader decides.
  const [sameCourse, setSameCourse] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  const pick = (f?: File) => {
    setError(undefined);
    if (f && !/\.zip$/i.test(f.name)) return setError('That file is not a ZIP. Export the course as a SCORM or HTML5 .zip file and drop that in.');
    setFile(f);
    setTrusted(false);
    setSameCourse(true);
    if (f) setUrl('');
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    pick(e.dataTransfer.files[0]);
  };

  const list = projects.data ?? [];
  const engines = learner ? { explore: true, accessibility: true, layout: true, functional: true, qaProfile: 'functional' as const } : { explore: true, accessibility: true, layout: true, functional: false, qaProfile: 'quick' as const };

  const zipName = (f: File) => f.name.replace(/\.zip$/i, '').trim() || 'Course';
  const earlierZip = file ? list.find((p) => !p.courseUrl && p.name === zipName(file)) : undefined;
  const projectFor = async (name: string, courseUrl?: string, reuse = true): Promise<ProjectListItem | { id: string; lastRun?: undefined }> => {
    const same = reuse ? list.find((p) => (courseUrl ? p.courseUrl === courseUrl : !p.courseUrl && p.name === name)) : undefined;
    const taken = new Set(list.map((p) => p.name));
    let unique = name;
    for (let n = 2; !reuse && taken.has(unique); n++) unique = `${name} (${n})`;
    return same ?? (await api.createProject({ name: unique, ...(courseUrl ? { courseUrl } : {}) }));
  };
  /** The last full scan of a course: a rerun of one test or one screen is never the one compared with or repeated. */
  const lastFull = async (projectId: string, packageId?: string) =>
    (await api.listRuns(projectId).catch(() => [])).find((r) => !r.config.focus && (r.status === 'completed' || r.status === 'partial') && (!packageId || (r.config.target.kind === 'package' && r.config.target.packageId === packageId)));

  const startLink = async () => {
    const address = url.trim();
    const project = await projectFor(courseNameFromUrl(address), address);
    // Scanned before with the same setting: scan it again as the next version, so the report can say what changed.
    const last = project.lastRun ? await lastFull(project.id) : undefined;
    const sameSetting = last && Boolean(last.config.engines.functional) === learner;
    const run = sameSetting ? await api.retestRun(last.id) : await api.createScan(project.id, { url: address, ...engines });
    window.location.hash = `#/runs/${run.id}`;
  };

  const startZip = async (f: File) => {
    if (limits.data && f.size > limits.data.maxUploadBytes) throw new ApiError(`This file is ${mb(f.size)}. The largest ZIP accepted is ${mb(limits.data.maxUploadBytes)}.`, 413);
    const project = await projectFor(zipName(f), undefined, sameCourse);
    const earlier = sameCourse ? (await api.listPackages(project.id).catch(() => [] as PackageView[])).sort((a, b) => (b.version ?? 0) - (a.version ?? 0) || b.createdAt.localeCompare(a.createdAt))[0] : undefined;
    setBusy('Uploading the course…');
    const pkg = await api.uploadPackage(project.id, f, earlier?.id);
    // The previous version's last full scan, so this one is compared with it.
    const baseline = earlier ? await lastFull(project.id, earlier.id) : undefined;
    setBusy('Starting the scan…');
    let res: Awaited<ReturnType<typeof api.scanPackage>>;
    try {
      res = await api.scanPackage(pkg.id, { acknowledgeLocalExecution: true, ...(baseline ? { baselineRunId: baseline.id } : { launch: 'all' as const }), ...engines });
    } catch (err) {
      // The lesson scanned before is not in this version: the upload is kept, and its page asks which lesson to scan.
      if (err instanceof ApiError && err.status === 409 && (err.body as { launchChanged?: boolean } | undefined)?.launchChanged) {
        window.location.hash = `#/packages/${pkg.id}`;
        return;
      }
      throw err;
    }
    window.location.hash = res.runs.length === 1 ? `#/runs/${res.runs[0]!.id}` : `#/projects/${project.id}/batch?runs=${res.runs.map((r) => r.id).join(',')}${res.notScanned.length ? `&skipped=${encodeURIComponent(JSON.stringify(res.notScanned))}` : ''}`;
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(undefined);
    if (!file && !url.trim()) return setError('Drop in a course ZIP, or paste the link to a published course.');
    if (file && !trusted) return setError('Confirm that you trust this course first: its own code runs on this computer during the scan.');
    setBusy('Starting…');
    try {
      if (file) await startZip(file);
      else await startLink();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `The scan could not start: ${String(err)}`);
      setBusy(undefined);
    }
  };

  const recent = [...list].filter((p) => p.lastRun).sort((a, b) => (b.lastRun!.queuedAt ?? '').localeCompare(a.lastRun!.queuedAt ?? '')).slice(0, 5);

  return (
    <div className="start-page">
      <h1>Scan a course</h1>
      <p className="start-lead">Drop in a course, or paste its link. The scan finds what would break or trip up a learner, and shows where each problem is.</p>
      <form className="start-card card" onSubmit={submit} noValidate>
        <div
          className={`start-drop${dragging ? ' dragging' : ''}${file ? ' has-file' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          {file ? (
            <p>
              <strong>{file.name}</strong> <span className="muted">· {mb(file.size)}</span>{' '}
              <button type="button" className="btn btn-quiet btn-small" onClick={() => pick(undefined)}>
                Remove
              </button>
            </p>
          ) : (
            <>
              <p className="start-drop-title">Drop a course ZIP here</p>
              <p className="muted">SCORM 1.2, SCORM 2004 or HTML5, exported from Storyline, Rise or any other tool.</p>
              <button type="button" className="btn btn-secondary" onClick={() => input.current?.click()}>
                Choose a file
              </button>
            </>
          )}
          <input ref={input} type="file" accept=".zip,application/zip" hidden aria-label="Course ZIP file" onChange={(e) => pick(e.target.files?.[0])} />
        </div>

        <p className="start-or">or</p>

        <div className="field">
          <label htmlFor="start-url">Link to a published course</label>
          <input
            id="start-url"
            type="url"
            placeholder="https://"
            value={url}
            disabled={Boolean(file)}
            onChange={(e) => {
              setUrl(e.target.value);
              setError(undefined);
            }}
          />
        </div>

        <label className="start-switch">
          <input type="checkbox" role="switch" checked={learner} onChange={(e) => setLearner(e.target.checked)} />
          <span>
            <strong>Play it like a learner</strong>
            <span className="muted"> · presses Next, opens tabs and answers questions in a real browser. Takes a few minutes longer.</span>
          </span>
        </label>

        {file && earlierZip && (
          <label className="start-trust">
            <input type="checkbox" checked={sameCourse} onChange={(e) => setSameCourse(e.target.checked)} />
            <span>
              This is a new version of <strong>{earlierZip.name}</strong>, scanned before. The report will say what was fixed since then. Untick this if it is a different course.
            </span>
          </label>
        )}

        {file && (
          <label className="start-trust">
            <input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} />
            <span>I trust this course. Its own code runs in a browser on this computer during the scan, with internet access blocked.</span>
          </label>
        )}

        {error && (
          <p className="alert alert-error" role="alert">
            {error}
          </p>
        )}

        <div className="start-actions">
          <button type="submit" className="btn btn-primary btn-large" disabled={Boolean(busy)}>
            {busy ?? 'Start scan'}
          </button>
          <a href="#/projects?new=1" className="start-more">
            More options
          </a>
        </div>
      </form>

      {recent.length > 0 && (
        <section className="start-recent" aria-labelledby="recent-h">
          <h2 id="recent-h">Recent courses</h2>
          <ul className="plain">
            {recent.map((p) => (
              <li key={p.id}>
                <a href={`#/runs/${p.lastRun!.id}`}>{p.name}</a> <span className="muted">· {new Date(p.lastRun!.queuedAt).toLocaleDateString()}</span>
              </li>
            ))}
          </ul>
          <p>
            <a href="#/projects">All courses</a>
          </p>
        </section>
      )}
    </div>
  );
}

/** A readable course name from its address: the host and the last meaningful part of the path. */
export function courseNameFromUrl(address: string): string {
  try {
    const u = new URL(address);
    const part = u.pathname.split('/').filter((x) => x && !/^(index|story|launch)\.html?$/i.test(x)).pop();
    return part ? `${decodeURIComponent(part)} (${u.hostname})` : u.hostname;
  } catch {
    return address.slice(0, 80) || 'Course';
  }
}

const mb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

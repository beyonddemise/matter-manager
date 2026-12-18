/**
 * Which project the interface is showing.
 *
 * Every device holds one or more project databases, listed in the local index; the projects page
 * is where one is chosen (Open), and this module remembers the choice and, given the page's
 * model, says which database the views open and whether it may be written to.
 *
 * @module
 */

import { isLocalOnlyDatabase } from '../data/index.js'
import { writeStoredPreference } from './preferences.js'
import type { ProjectsModel } from './projects-model.js'

/**
 * The choice stored before projects had ids of their own on every device: today's catalogue.
 *
 * Still the default when nothing is stored, and still matched, because browsers that used the
 * header switcher hold it. It means {@link LOCAL_DATABASE_NAME}.
 */
export const LOCAL_PROJECT_ID = 'local'

/** The database the first-run catalogue has always lived in. Unchanged, so nothing moves. */
export const LOCAL_DATABASE_NAME = 'project_local'

/**
 * What the views open when this account has no project on this device and the catalogue is
 * another account's (#391): an empty database, opened read-only, so nothing is shown that is not
 * this account's and nothing can be recorded where no project would list it.
 *
 * Named outside both `project_` ranges on purpose. Not local-only, so signing out removes it like
 * any database the session opened (`removeLocalDatabases`); and never a server project's name, so
 * replication and the index never mistake it for one.
 */
export const NO_PROJECT_DATABASE_NAME = 'mm-no-project'

export const CURRENT_PROJECT_KEY = 'matter-manager.project'

/**
 * Announced when the open project changes.
 *
 * The views hold their repositories in a field, resolved once, because re-resolving on every
 * render would open a second handle on the same database and fire every change feed twice. So a
 * switch has to tell them, and this is how.
 */
export const PROJECT_CHANGED = 'matter-manager:project-changed'

/**
 * Announced when the open project's documents may have changed under the views: replication
 * brought some down, or somebody pressed Refresh.
 *
 * Unlike {@link PROJECT_CHANGED} the project is the same, so a view keeps its repositories and
 * its state and only re-reads. The forms do not listen: a re-read there would overwrite what
 * somebody is typing.
 */
export const PROJECT_DATA_CHANGED = 'matter-manager:project-data-changed'

/** Which project to make current, and how to open it. */
export interface CurrentTarget {
  readonly dbName: string
  /** What the current-project choice remembers: the project id, or the name while local-only. */
  readonly id: string
  readonly editable: boolean
}

/**
 * The project id currently open, defaulting to the local catalogue.
 *
 * Read by hand rather than through `readStoredPreference`, which takes the set of permitted
 * values: a project id is a uuid from the server, so there is no closed set to check against.
 * The guard around the supplier is the part that matters and is kept.
 */
export function readCurrentProjectId(getStorage: () => Pick<Storage, 'getItem'>): string {
  try {
    return getStorage().getItem(CURRENT_PROJECT_KEY) ?? LOCAL_PROJECT_ID
  } catch {
    // Private browsing, or an origin refusing storage. See `preferences.ts` on why the supplier
    // is called inside the guard rather than passed as an object.
    return LOCAL_PROJECT_ID
  }
}

/** Remembers the open project. A refused write costs the choice on reload, not the session. */
export function writeCurrentProjectId(
  getStorage: () => Pick<Storage, 'setItem'>,
  projectId: string,
): void {
  writeStoredPreference(getStorage, CURRENT_PROJECT_KEY, projectId)
}

/**
 * The project the views open, given the stored choice and the page's model.
 *
 * The choice is matched by **database name, then project id**, because Open stores
 * `projectId ?? dbName`: a local-only project has only its name, and a project promoted since it
 * was chosen keeps its old name in storage. A promotion's source never matches by id. The legacy
 * {@link LOCAL_PROJECT_ID} means the first-run catalogue. Only projects with a database on this
 * device are candidates.
 *
 * When nothing matches — a copy removed, signed out, a stale id — it falls back to the first
 * local-only project (always editable), then to any copy, then to the first-run catalogue, or,
 * when that is another account's ({@link NO_PROJECT_DATABASE_NAME}), to an empty read-only one.
 * **Never an empty answer**: a view handed no database shows an empty catalogue, which looks
 * exactly like having lost everything.
 *
 * `editable` is the model's: that is how a lapsed owner's server project, or an archived one's
 * copy, comes to open read-only.
 *
 * @param storedId the stored choice ({@link readCurrentProjectId})
 * @param model the page's model, built from the projects this account may see
 * @param options.catalogueHidden whether `project_local` is indexed for another account
 *   (`ProjectFacts.catalogueHidden`), so the last fallback must not be it
 */
export function resolveCurrentProject(
  storedId: string,
  model: ProjectsModel,
  { catalogueHidden = false }: { readonly catalogueHidden?: boolean } = {},
): CurrentTarget {
  const onDevice = [...model.owned, ...model.shared].filter((row) => row.location !== 'server')
  const wanted = storedId === LOCAL_PROJECT_ID ? LOCAL_DATABASE_NAME : storedId
  const chosen =
    // The database named first: it is the exact choice, and for a local-only project the only one.
    onDevice.find((row) => row.dbName === wanted) ??
    // Then the project id — never on a promotion's source, which records the id before its data
    // has moved: the choice then means the survivor, and the source is about to be destroyed.
    onDevice.find((row) => row.projectId === wanted && !isLocalOnlyDatabase(row.dbName)) ??
    onDevice.find((row) => row.projectId === undefined) ??
    onDevice[0]
  if (chosen === undefined) {
    // The catalogue by name only while it is nobody else's: hidden from this account's list, it
    // is another account's project, and opening it would show their devices all the same (#391).
    // The stored choice is kept as the id, so nothing is written over it: it may be the other
    // account's, who would find it again on signing back in.
    if (catalogueHidden) return { dbName: NO_PROJECT_DATABASE_NAME, id: storedId, editable: false }
    return { dbName: LOCAL_DATABASE_NAME, id: LOCAL_DATABASE_NAME, editable: true }
  }
  return { dbName: chosen.dbName, id: chosen.projectId ?? chosen.dbName, editable: chosen.editable }
}

// Datentypen
export interface Project {
  id: string;
  name: string;
  createdAt: string;
  hasPassword?: boolean;
}

export interface User {
  id: string;
  name: string;
  color: string;
  disabledSkills?: string[]; // skill IDs
}

export interface Skill {
  id: string;
  name: string;
}

export interface Evaluation {
  evaluatorId: string;
  evaluatedUserId: string;
  skills: Record<string, number>; // keyed by skill ID
}

export interface RatingLevel {
  level: number;
  title: string;
  description: string;
}

export interface DisplaySettings {
  showSeparateEvaluation?: boolean; // default true
  showIndividualEvaluations?: boolean; // default false
}

export interface Template {
  skills: Skill[];
  targetValues?: Record<string, number>; // keyed by skill ID
  ratingLevels?: RatingLevel[];
  displaySettings?: DisplaySettings;
}

// ===== Versionsverlauf =====

type Ref = { id: string; name: string };

/** Kurzfassung einer Projektaenderung (Personen, Kompetenzen, Name). */
export interface ProjectChangeSummary {
  name?: { before: string | null; after: string | null };
  usersAdded?: Ref[];
  usersRemoved?: Ref[];
  usersChanged?: Ref[];
  skillsAdded?: Ref[];
  skillsRemoved?: Ref[];
  templateOther?: boolean;
  passwordChanged?: boolean;
  deleted?: boolean;
}

interface HistoryEntryBase {
  id: string;
  at: number; // Unix-ms
  /** save = normal gespeichert, legacy = alter Browser, restore = wiederhergestellt */
  source: 'save' | 'legacy' | 'restore';
  restoredFrom?: string;
}

export interface EvaluationHistoryEntry extends HistoryEntryBase {
  kind: 'evaluation';
  evaluatorId: string;
  evaluatedUserId: string;
  /** null = es gab keine Bewertung */
  before: Record<string, number> | null;
  after: Record<string, number> | null;
}

export interface ProjectHistoryEntry extends HistoryEntryBase {
  kind: 'project';
  summary: ProjectChangeSummary;
}

export type HistoryEntry = EvaluationHistoryEntry | ProjectHistoryEntry;

export interface HistoryPage {
  entries: HistoryEntry[];
  nextCursor: string | null;
  /** Zeitpunkt des aeltesten Eintrags — davor ist nichts aufgezeichnet. */
  since: number | null;
}

export interface EvaluationDifference {
  evaluatorId: string;
  evaluatedUserId: string;
  then: Record<string, number> | null;
  now: Record<string, number> | null;
}

export interface HistorySnapshot {
  at: number;
  since: number | null;
  evaluations: Evaluation[];
  differences: EvaluationDifference[];
}

export type RestoreRequest =
  | { entryId: string }
  | { at: number; pairs?: Array<{ evaluatorId: string; evaluatedUserId: string }> };

export interface RestoreResult {
  restored: number;
  evaluations: Evaluation[];
  project?: { name: string; users: User[]; template: Template };
}

// DataProvider Interface - kann von verschiedenen Backends implementiert werden
export interface DataProvider {
  // Projekte
  getProjects(): Promise<Project[]>;
  createProject(name: string, password?: string): Promise<Project>;
  deleteProject(id: string): Promise<void>;
  validatePassword(projectId: string, password: string): Promise<boolean>;

  // Template
  getTemplate(projectId: string): Promise<Template | null>;
  saveTemplate(projectId: string, template: Template): Promise<void>;

  // Users
  getUsers(projectId: string): Promise<User[]>;
  saveUsers(projectId: string, users: User[]): Promise<void>;

  // Evaluations
  getEvaluations(projectId: string): Promise<Evaluation[]>;
  saveEvaluations(projectId: string, evaluations: Evaluation[]): Promise<void>;
  /**
   * Wendet `mutate` auf den aktuellen Serverstand an und speichert das
   * Ergebnis, ohne Bewertungen anderer Personen zu ueberschreiben.
   * Liefert die gespeicherte Liste zurueck.
   */
  updateEvaluations(
    projectId: string,
    mutate: (current: Evaluation[]) => Evaluation[]
  ): Promise<Evaluation[]>;

  // Versionsverlauf
  getHistory(projectId: string, opts?: { cursor?: string; limit?: number }): Promise<HistoryPage>;
  getHistorySnapshot(projectId: string, at: number): Promise<HistorySnapshot>;
  restoreHistory(projectId: string, request: RestoreRequest): Promise<RestoreResult>;
}

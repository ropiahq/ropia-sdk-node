const MAX_GOALS = 10_000;
const MAX_SUBJECT_BYTES = 200;

/** Whether Ropia takes this id. It counts bytes, and one it refuses loses the whole batch. */
export function isSubjectId(id: string): boolean {
  return id !== '' && Buffer.byteLength(id) <= MAX_SUBJECT_BYTES;
}

/** That one subject reached the goal of one run of an experiment. */
export interface ReachedGoal {
  goal: string;
  reachedAt: string;
  runId: string;
  subjectId: string;
}

/** Who reached a goal in this window. A subject is held once for each run, with the latest time. */
export class Goals {
  #reached = new Map<string, ReachedGoal>();

  get size(): number {
    return this.#reached.size;
  }

  add(goal: string, runId: string, subjectId: string, now: number): void {
    const id = `${runId}\n${subjectId}`;
    if (!isSubjectId(subjectId) || (this.#reached.size >= MAX_GOALS && !this.#reached.has(id))) return;
    this.#reached.set(id, { goal, reachedAt: new Date(now).toISOString(), runId, subjectId });
  }

  take(): ReachedGoal[] {
    const reached = [...this.#reached.values()];
    this.#reached = new Map();
    return reached;
  }
}

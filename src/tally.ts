// A small client for the Tally REST API (https://developers.tally.so).
// Only read calls are made. AlmostSent never creates, changes or deletes anything in Tally.

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export const TALLY_API = "https://api.tally.so";
/** Pinned so a new Tally API version can't change response shapes under us. */
export const TALLY_VERSION = "2025-02-01";

export class TallyError extends Error {
  constructor(
    readonly status: number,
    readonly userMessage: string,
  ) {
    super(`Tally API ${status}: ${userMessage}`);
  }
  /** The key no longer works: revoked, or its creator left the organization. */
  get keyInvalid(): boolean {
    return this.status === 401;
  }
  get rateLimited(): boolean {
    return this.status === 429;
  }
  get notFound(): boolean {
    return this.status === 404;
  }
}

export interface TallyUser {
  id: string;
  fullName?: string;
  firstName?: string;
  lastName?: string;
  email: string;
  subscriptionPlan?: string;
  organizationId?: string;
}

export interface TallyForm {
  id: string;
  name: string;
  workspaceId?: string;
  status?: string;
  numberOfSubmissions?: number;
  isClosed?: boolean;
  settings?: { hasPartialSubmissions?: boolean } & Record<string, unknown>;
}

export interface TallyQuestion {
  id: string;
  type?: string;
  title?: string;
  isDeleted?: boolean;
  fields?: { uuid: string; type?: string; title?: string; blockGroupUuid?: string }[];
}

export interface TallyResponse {
  id?: string;
  questionId: string;
  respondentId?: string;
  submissionId?: string | null;
  sessionUuid?: string;
  answer?: unknown;
  formattedAnswer?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface TallySubmission {
  id: string;
  formId?: string;
  respondentId?: string;
  isCompleted?: boolean;
  submittedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  previewUrl?: string;
  pdfUrl?: string;
  locale?: string | null;
  responses?: TallyResponse[];
}

export interface SubmissionPage {
  page?: number;
  limit?: number;
  hasMore?: boolean;
  questions?: TallyQuestion[];
  submissions?: TallySubmission[];
}

export class Tally {
  /** Requests made by this client, so callers can stay under Tally's 100 a minute. */
  calls = 0;

  constructor(
    private readonly key: string,
    private readonly fetchFn: Fetch,
  ) {}

  private async get<T>(path: string): Promise<T> {
    this.calls++;
    let res: Response;
    try {
      res = await this.fetchFn(TALLY_API + path, {
        headers: {
          Authorization: `Bearer ${this.key}`,
          "tally-version": TALLY_VERSION,
          Accept: "application/json",
          "User-Agent": "AlmostSent (+https://github.com/thomas-sodon/almostsent)",
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new TallyError(0, "Tally didn't answer. We'll try again shortly.");
    }
    if (!res.ok) {
      // Drain the body; error bodies aren't documented, so don't rely on their shape.
      await res.text().catch(() => "");
      throw new TallyError(res.status, messageFor(res.status));
    }
    return (await res.json()) as T;
  }

  me(): Promise<TallyUser> {
    // Never pass ?timezone=: on this endpoint it changes the user's stored timezone.
    return this.get<TallyUser>("/users/me");
  }

  /** All forms the key can see, up to maxPages of 500. */
  async forms(maxPages = 4): Promise<TallyForm[]> {
    const out: TallyForm[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const body = await this.get<{ items?: TallyForm[]; hasMore?: boolean } | TallyForm[]>(
        `/forms?page=${page}&limit=500`,
      );
      // Before tally-version 2025-02-01 this endpoint returned a bare array.
      const items = Array.isArray(body) ? body : (body.items ?? []);
      out.push(...items);
      if (Array.isArray(body) || !body.hasMore || items.length === 0) break;
    }
    return out;
  }

  form(formId: string): Promise<TallyForm> {
    return this.get<TallyForm>(`/forms/${encodeURIComponent(formId)}`);
  }

  submissions(formId: string, filter: "partial" | "completed", page: number, limit = 500): Promise<SubmissionPage> {
    return this.get<SubmissionPage>(
      `/forms/${encodeURIComponent(formId)}/submissions?filter=${filter}&page=${page}&limit=${limit}`,
    );
  }

  submission(formId: string, submissionId: string): Promise<{ questions?: TallyQuestion[]; submission?: TallySubmission }> {
    return this.get(`/forms/${encodeURIComponent(formId)}/submissions/${encodeURIComponent(submissionId)}`);
  }
}

function messageFor(status: number): string {
  switch (status) {
    case 401:
      return "Tally didn't accept this API key. It may have been deleted, or the person who made it left the Tally organization.";
    case 403:
      return "This API key can't see that form.";
    case 404:
      return "Tally couldn't find that form or submission.";
    case 429:
      return "Tally asked us to slow down. We'll try again in a few minutes.";
    default:
      return status >= 500 ? "Tally had a problem. We'll try again shortly." : `Tally returned an error (${status}).`;
  }
}

/** The latest moment the respondent did anything, in ms, or null if unknown. */
export function lastActivity(s: TallySubmission): number | null {
  let latest: number | null = null;
  const consider = (v: string | null | undefined) => {
    if (!v) return;
    const t = Date.parse(v);
    if (Number.isFinite(t) && (latest === null || t > latest)) latest = t;
  };
  for (const r of s.responses ?? []) {
    consider(r.updatedAt);
    consider(r.createdAt);
  }
  consider(s.updatedAt);
  if (latest === null) consider(s.submittedAt);
  return latest;
}

/** The person behind a submission, if Tally gives one. */
export function respondentOf(s: TallySubmission): string | null {
  return s.respondentId ?? s.responses?.find((r) => r.respondentId)?.respondentId ?? null;
}

export function displayName(u: TallyUser): string {
  return u.fullName || [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email;
}

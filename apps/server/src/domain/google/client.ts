// Small typed client for the fixed Google endpoints. No caller-supplied URL is
// ever fetched; course ids only go into an encoded path segment.
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const CLASSROOM_ENDPOINT = "https://classroom.googleapis.com/v1";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
// The read-only coursework scope is not registrable in some Google Cloud
// projects; the broader one is the only student scope offered there. The
// client still issues read-only requests only. Drive is needed to download
// the files attached to coursework.
const SCOPES = [
  "https://www.googleapis.com/auth/classroom.courses.readonly",
  "https://www.googleapis.com/auth/classroom.coursework.me",
  "https://www.googleapis.com/auth/drive.readonly",
];
const DRIVE_ENDPOINT = "https://www.googleapis.com/drive/v3/files";
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
// Same ceiling as the other server fetch limit (fetchPublicText); Classroom
// pages are far smaller, so a bigger reply is a bug or an abuse attempt.
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export interface GoogleCourse {
  id: string;
  name: string;
  timeZone: string;
}

export interface GoogleCoursework {
  id: string;
  courseId: string;
  title: string;
  description?: string;
  dueDate?: { year: number; month: number; day: number };
  /** Google leaves out zero values, so either part can be missing (means 0). */
  dueTime?: { hours?: number; minutes?: number };
  alternateLink?: string;
  updateTime?: string;
  state?: string;
  /** Attachments and links of the assignment, one of each kind per entry. */
  materials?: GoogleMaterial[];
}

/** The signed-in student's work for one coursework item. */
export interface GoogleSubmission {
  id: string;
  courseId: string;
  courseWorkId: string;
  userId?: string;
  /** `NEW`, `CREATED`, `TURNED_IN`, `RETURNED`, `RECLAIMED_BY_STUDENT`. */
  state?: string;
}

export interface GoogleMaterial {
  /** Google wraps the Drive file once more, with the sharing mode beside it. */
  driveFile?: { driveFile?: { id?: string; title?: string; alternateLink?: string }; shareMode?: string };
  youtubeVideo?: { id?: string; title?: string; alternateLink?: string };
  link?: { url?: string; title?: string };
  form?: { formUrl?: string; title?: string; responseUrl?: string };
}

/** A downloaded attachment; Google-native documents arrive exported as PDF. */
export interface GoogleFile {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export interface GoogleTokens {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  scope?: string;
}

export interface GoogleClient {
  authorizeUrl(state: string, redirectUri: string, reconnect: boolean): string;
  exchangeCode(code: string, redirectUri: string): Promise<GoogleTokens>;
  refresh(refreshToken: string): Promise<GoogleTokens>;
  listCourses(accessToken: string): Promise<GoogleCourse[]>;
  listCoursework(accessToken: string, courseId: string): Promise<GoogleCoursework[]>;
  revoke(accessToken: string): Promise<void>;
  downloadFile(accessToken: string, fileId: string): Promise<GoogleFile>;
  listSubmissions(accessToken: string, courseId: string, courseworkId: string): Promise<GoogleSubmission[]>;
}

/** `code` is the Google error (`invalid_grant`) or, failing that, a status name. */
export class GoogleApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "GoogleApiError";
  }
}

type Json = Record<string, unknown>;
/** Only genuinely empty bodies are tolerated, and only at endpoints that return none. */
type BodyMode = "strict" | "empty" | "error";
const badJson = (message: string) => new GoogleApiError(502, "invalid_json_response", message);

/** Read a bounded body before parsing it; never parse an oversized reply. */
async function readJson(response: Response, mode: BodyMode): Promise<Json> {
  const reader = response.body?.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new GoogleApiError(413, "response_too_large", `Google API response exceeds ${MAX_RESPONSE_BYTES} bytes`);
      }
      parts.push(value);
    }
  }
  const text = Buffer.concat(parts).toString("utf8");
  if (!text) {
    if (mode === "strict") throw badJson("Google API returned an empty response");
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Error replies are not guaranteed to be JSON; successful ones must be.
    if (mode === "error") return {};
    throw badJson("Google API returned malformed JSON");
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Json;
  if (mode === "error") return {};
  throw badJson("Google API response was not a JSON object");
}

export function googleClient(
  clientId: string,
  clientSecret: string,
  fetchImpl: typeof fetch = fetch,
): GoogleClient {
  async function requestJson(url: string, init: RequestInit, allowEmptyBody = false): Promise<Json> {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = await readJson(response, !response.ok ? "error" : allowEmptyBody ? "empty" : "strict");
    if (!response.ok) {
      const error = body.error;
      const detail = typeof error === "object" && error !== null ? error as Json : {};
      const code = typeof error === "string"
        ? error
        : String(detail.error ?? detail.status ?? detail.code ?? "http_error");
      const message = typeof detail.message === "string"
        ? detail.message
        : typeof body.error_description === "string"
          ? body.error_description
          : `Google API request failed with status ${response.status}`;
      throw new GoogleApiError(response.status, code, message);
    }
    return body;
  }

  async function getJson(url: string, accessToken: string): Promise<Json> {
    return requestJson(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
  }

  async function tokenRequest(params: URLSearchParams): Promise<GoogleTokens> {
    const body = new URLSearchParams(params);
    body.set("client_id", clientId);
    body.set("client_secret", clientSecret);
    const data = await requestJson(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (typeof data.access_token !== "string" || data.access_token.length === 0) {
      throw new GoogleApiError(502, "missing_access_token", "Google token response did not contain an access token");
    }
    return {
      accessToken: data.access_token,
      ...(typeof data.refresh_token === "string" ? { refreshToken: data.refresh_token } : {}),
      ...(typeof data.expires_in === "number" ? { expiresIn: data.expires_in } : {}),
      ...(typeof data.scope === "string" ? { scope: data.scope } : {}),
    };
  }

  async function paginate<T>(path: string, baseParams: URLSearchParams, listKey: string, accessToken: string): Promise<T[]> {
    const items: T[] = [];
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams(baseParams);
      if (pageToken) query.set("pageToken", pageToken);
      const data = await getJson(`${CLASSROOM_ENDPOINT}${path}?${query}`, accessToken);
      const page = data[listKey];
      // Google omits the array entirely when the list is empty.
      if (page !== undefined) {
        if (!Array.isArray(page)) throw badJson(`Google API response has a ${listKey} that is not an array`);
        for (const item of page) items.push(item as T);
      }
      pageToken = typeof data.nextPageToken === "string" && data.nextPageToken
        ? data.nextPageToken
        : undefined;
    } while (pageToken);
    return items;
  }

  return {
    authorizeUrl(state, redirectUri, reconnect) {
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: SCOPES.join(" "),
        access_type: "offline",
        state,
      });
      if (reconnect) params.set("prompt", "consent");
      return `${AUTH_ENDPOINT}?${params}`;
    },

    exchangeCode(code, redirectUri) {
      return tokenRequest(new URLSearchParams({
        code,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }));
    },

    refresh(refreshToken) {
      return tokenRequest(new URLSearchParams({
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }));
    },

    listCourses(accessToken) {
      return paginate<GoogleCourse>(
        "/courses",
        new URLSearchParams({ courseStates: "ACTIVE" }),
        "courses",
        accessToken,
      );
    },

    listCoursework(accessToken, courseId) {
      return paginate<GoogleCoursework>(
        `/courses/${encodeURIComponent(courseId)}/courseWork`,
        new URLSearchParams({ courseWorkStates: "PUBLISHED" }),
        "courseWork",
        accessToken,
      );
    },

    listSubmissions(accessToken, courseId, courseworkId) {
      return paginate<GoogleSubmission>(
        `/courses/${encodeURIComponent(courseId)}/courseWork/${encodeURIComponent(courseworkId)}/studentSubmissions`,
        new URLSearchParams({ userId: "me" }),
        "studentSubmissions",
        accessToken,
      );
    },

    async revoke(accessToken) {
      await requestJson(REVOKE_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: accessToken }).toString(),
      }, true);
    },

    async downloadFile(accessToken, fileId) {
      const id = encodeURIComponent(fileId);
      const meta = await getJson(`${DRIVE_ENDPOINT}/${id}?fields=name%2CmimeType&supportsAllDrives=true`, accessToken);
      const name = typeof meta.name === "string" ? meta.name : "file";
      const mime = typeof meta.mimeType === "string" ? meta.mimeType : "application/octet-stream";
      // Google-native documents (Docs, Sheets, Slides) have no media to download.
      const exported = mime.startsWith("application/vnd.google-apps.");
      const url = exported
        ? `${DRIVE_ENDPOINT}/${id}/export?mimeType=${encodeURIComponent("application/pdf")}`
        : `${DRIVE_ENDPOINT}/${id}?alt=media&supportsAllDrives=true`;
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) {
        const body = await readJson(response, "error");
        const error = body.error;
        const detail = typeof error === "object" && error !== null ? (error as Json) : {};
        const code = typeof error === "string" ? error : String(detail.status ?? detail.code ?? "http_error");
        throw new GoogleApiError(response.status, code, typeof detail.message === "string" ? detail.message : `Drive request failed with status ${response.status}`);
      }
      const reader = response.body?.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_FILE_BYTES) {
            await reader.cancel();
            throw new GoogleApiError(413, "file_too_large", `Drive file exceeds ${MAX_FILE_BYTES} bytes`);
          }
          parts.push(value);
        }
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      return { name, mime: exported ? "application/pdf" : mime, bytes };
    },
  };
}

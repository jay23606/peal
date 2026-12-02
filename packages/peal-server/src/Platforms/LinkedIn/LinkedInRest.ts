import { check, Credentials } from "@distilled.cloud/linkedin/Credentials";
import type { LinkedInOpContext } from "@distilled.cloud/linkedin/Protocol";
import { Retry } from "@distilled.cloud/linkedin/Retry";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { CallRefusal } from "../Adapter.ts";
import { json, retryAfterMillis, unanswered } from "../Exchange.ts";
import { type NoAnswer, type PlatformAnswer, PlatformHttp, type Upload } from "../PlatformHttp.ts";
import { ContentRefused } from "../Refusal/ContentRefused.ts";
import { MediaRefused } from "../Refusal/MediaRefused.ts";
import { RateLimited } from "../Refusal/RateLimited.ts";
import { TokenRefused } from "../Refusal/TokenRefused.ts";
import { Unavailable } from "../Refusal/Unavailable.ts";
import { type SdkFailure, sdkFailureOf } from "../SdkFailure.ts";
import { type Limits, withLimits, withSdk } from "../SdkHttp.ts";
import type { LinkedInSettings } from "./LinkedInSettings.ts";

// LinkedIn's versioned REST API, as every LinkedIn adapter calls it:
// through `@distilled.cloud/linkedin`, with the account's token, the
// pinned version (`LinkedIn-Version`, without which LinkedIn answers 400,
// and 426 once it is retired) and Rest.li 2.0, on `withSdk`. What failed is
// read as a status and LinkedIn's error code, never its message.
//
// Over `PlatformHttp` still: the bytes sent to the upload addresses
// LinkedIn gives (presigned storage, not the API), and the calls the SDK
// cannot make yet. Its `listSocialActionComments` takes no `start` or
// `count` (LinkedIn then answers ten comments a page), its share
// statistics finder no `ugcPosts`, and core writes a path key with
// `encodeURIComponent`, which leaves a comment URN's parentheses as they
// are, where Rest.li reads them as a compound key: a comment list, a
// comment under a comment, and a ugcPost's statistics are written here.

/** A URN as Rest.li 2.0 takes one in a path or a query: every reserved character escaped, parentheses included. */
export const encodedUrn = (urn: string): string => encodeURIComponent(urn).replaceAll("(", "%28").replaceAll(")", "%29");

/** Whether the account is a company page: its id is the page's URN. */
export const isOrganization = (accountId: string): boolean => accountId.startsWith("urn:li:organization:");

/** The URN a post and its uploads are by: the page's own, or the person a member's OpenID subject names. */
export const authorUrnOf = (accountId: string): string => (isOrganization(accountId) ? accountId : `urn:li:person:${accountId}`);

/** A post's URN: `urn:li:share:<id>` or `urn:li:ugcPost:<id>`. */
export const postUrn = /^urn:li:(?:share|ugcPost):[\w-]+$/u;

/** How a call failed: no answer, LinkedIn's (or something's on the way) refusal, or a 2xx in another shape. */
export type Failed = SdkFailure;
export type Answered = Extract<Failed, { readonly _tag: "Answered" }>;

/**
 * LinkedIn's error body: `code` names the error, `status` repeats the
 * HTTP status (which tells LinkedIn's own answer from a page on the way),
 * `message` may quote the post, so it is only searched, never kept.
 */
export const LinkedInError = Schema.Struct({
  status: Schema.optional(Schema.Number),
  code: Schema.optional(Schema.String),
  serviceErrorCode: Schema.optional(Schema.Number),
  message: Schema.optional(Schema.String),
  errorDetails: Schema.optional(
    Schema.Struct({ inputErrors: Schema.optional(Schema.Array(Schema.Struct({ code: Schema.optional(Schema.String) }))) }),
  ),
});
export type LinkedInError = typeof LinkedInError.Type;

export const errorOf = (failed: Answered): LinkedInError =>
  Option.getOrElse(Schema.decodeUnknownOption(LinkedInError)(failed.body), (): LinkedInError => ({}));

/** Whether a refusal is LinkedIn's own JSON, not a server's page on the way. */
export const isLinkedInError = (failed: Answered): boolean => errorOf(failed).status === failed.status;

/** An answer to a call written over `PlatformHttp`, read as the SDK's failures are. */
export const answeredOf = (answer: PlatformAnswer, now: number): Answered => {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(answer.body));
  } catch {
    body = undefined;
  }
  return { _tag: "Answered", status: answer.status, code: null, body, retryAfterMillis: retryAfterMillis(answer, now) };
};

/** Whether LinkedIn's error names this (its code, a field's code, its words): read to decide, never kept. */
const mentions = (error: LinkedInError, word: string) =>
  [error.code, error.message, ...(error.errorDetails?.inputErrors ?? []).map(({ code }) => code)].some((text) =>
    (text ?? "").toUpperCase().includes(word),
  );

/** LinkedIn's limits are daily and reset at midnight UTC; it sends no header saying when. */
const untilMidnight = (failed: Answered, now: number) => {
  if (failed.retryAfterMillis !== null) return failed.retryAfterMillis;
  const midnight = new Date(now);
  midnight.setUTCHours(24, 0, 0, 0);
  return midnight.getTime() - now;
};

/**
 * What LinkedIn's refusal means. A 401 in LinkedIn's own body is the token's (LinkedIn renews a
 * page's only with a refresh token). A 403 is about the member's role or
 * the app's permissions, never the token: refused with LinkedIn's code. A
 * 426 is the operator's version to move (`LINKEDIN_API_VERSION`); a 409 or
 * a post whose media is not uploaded yet asks to try again. `call` says
 * whether an upload or the post itself was refused.
 */
export const refusalOf = (failed: Answered, call: "media" | "post", now: number): CallRefusal => {
  const { status } = failed;
  const error = errorOf(failed);
  // LinkedIn's own 401 carries its error body; a bare one is a page from something on the way, not the token's.
  if (status === 401) return isLinkedInError(failed) ? new TokenRefused() : new Unavailable({ code: "http401" });
  if (status === 429) return new RateLimited({ code: null, retryAfterMillis: untilMidnight(failed, now) });
  if (status >= 500) return new Unavailable({ code: `http${status}` });
  if (status === 426) return new Unavailable({ code: "apiVersionRetired" });
  if (call === "post" && mentions(error, "PROCESSING_FAILED")) return new MediaRefused({ code: "processingFailed" });
  if (status === 409 || (call === "post" && mentions(error, "WAITING_UPLOAD"))) return new Unavailable({ code: `http${status}` });
  if (call === "post" && mentions(error, "DUPLICATE")) return new ContentRefused({ code: "duplicate" });
  const code = error.code ?? error.errorDetails?.inputErrors?.[0]?.code ?? `http${status}`;
  return call === "media" ? new MediaRefused({ code }) : new ContentRefused({ code });
};

/** A failed call as a refusal: no answer is unavailable, a 2xx in another shape too. */
export const failedRefusal = (failed: Failed, call: "media" | "post", now: number): CallRefusal => {
  if (failed._tag === "NoAnswer") return unanswered(failed.noAnswer);
  if (failed._tag === "Unreadable") return new Unavailable({ code: "unreadableAnswer" });
  return refusalOf(failed, call, now);
};

/** An SDK answer read as `schema` (the SDK's fields are all optional; Peal's say what it needs), or `Unreadable`. */
export const decoded =
  <A>(schema: Schema.Codec<A, unknown>) =>
  (value: unknown): Effect.Effect<A, Failed> =>
    Option.match(Schema.decodeUnknownOption(schema)(value), {
      onNone: () => Effect.fail<Failed>({ _tag: "Unreadable" }),
      onSome: (found) => Effect.succeed(found),
    });

/** A token as the SDK gives it: text, or `Redacted` where its spec marks it sensitive. */
export const TokenText = Schema.Union([
  Schema.String,
  Schema.declare((value: unknown): value is Redacted.Redacted<string> => Redacted.isRedacted(value)),
]);

/** A token's text, whichever way the SDK gave it. */
export const reveal = (value: string | Redacted.Redacted<string>): string => (typeof value === "string" ? value : Redacted.value(value));

/** One page of comments as LinkedIn lists them. */
export const CommentsPage = Schema.Struct({
  elements: Schema.Array(
    Schema.Struct({
      actor: Schema.optional(Schema.String),
      commentUrn: Schema.optional(Schema.String),
      id: Schema.optional(Schema.String),
      parentComment: Schema.optional(Schema.String),
      created: Schema.optional(Schema.Struct({ time: Schema.optional(Schema.Number) })),
      message: Schema.optional(Schema.Struct({ text: Schema.optional(Schema.String) })),
      commentsSummary: Schema.optional(
        Schema.Struct({ aggregatedTotalComments: Schema.optional(Schema.Number), totalFirstLevelComments: Schema.optional(Schema.Number) }),
      ),
    }),
  ),
  paging: Schema.optional(Schema.Struct({ total: Schema.optional(Schema.Number) })),
});
export type CommentsPage = typeof CommentsPage.Type;

/** The calls the adapters make to LinkedIn, with the account's token and the pinned version. */
export const linkedinRest = (http: PlatformHttp["Service"], settings: LinkedInSettings) => {
  const headers = (accessToken: string) => ({
    accept: "application/json",
    authorization: `Bearer ${accessToken}`,
    "linkedin-version": settings.version,
    "x-restli-protocol-version": "2.0.0",
  });
  const failedOf = (sent: Effect.Effect<PlatformAnswer, NoAnswer>): Effect.Effect<PlatformAnswer, Failed> =>
    sent.pipe(
      Effect.mapError((noAnswer): Failed => ({ _tag: "NoAnswer", noAnswer })),
      Effect.flatMap((answer) =>
        answer.status >= 200 && answer.status < 300 ? Effect.succeed(answer) : Effect.fail<Failed>(answeredOf(answer, Date.now())),
      ),
    );
  return {
    /**
     * One SDK call: with the account's token (none for the token endpoint,
     * which takes the app's credentials in its form), the pinned version,
     * the settings' origins, failing with how it failed.
     */
    sdk:
      (accessToken: string | null, limits: Partial<Limits> = {}) =>
      <A, E extends { readonly _tag: string }>(call: Effect.Effect<A, E, LinkedInOpContext>): Effect.Effect<A, Failed> =>
        Effect.gen(function* () {
          // The version is checked as the settings are read: a config `check` refuses is a bug here.
          const config = yield* check({
            ...(accessToken === null ? {} : { accessToken: Redacted.make(accessToken) }),
            apiVersion: settings.version,
            apiBaseUrl: settings.api.origin,
            oauthBaseUrl: settings.oauth.origin,
          }).pipe(Effect.orDie);
          return yield* call.pipe(
            withSdk({ credentials: Credentials, retry: Retry }, config),
            withLimits(limits),
            Effect.mapError(sdkFailureOf),
            Effect.provideService(PlatformHttp, http),
          );
        }),
    /** A page of the comments under a post or a comment (the SDK takes no `start` or `count`, nor a comment's URN). */
    comments: (accessToken: string, on: string, start: number, count: number): Effect.Effect<CommentsPage, Failed> =>
      failedOf(
        http.send({
          url: new URL(`/rest/socialActions/${encodedUrn(on)}/comments?start=${start}&count=${count}`, settings.api),
          method: "GET",
          headers: headers(accessToken),
          body: null,
          maxBytes: 2 * 1024 * 1024,
        }),
      ).pipe(Effect.flatMap((answer) => Option.match(bodyOf(answer), { onNone: () => Effect.fail<Failed>({ _tag: "Unreadable" }), onSome: decoded(CommentsPage) }))),
    /** A comment under a comment, whose URN the SDK cannot write in its path: the answer as it came. */
    commentUnder: (accessToken: string, comment: string, body: unknown): Effect.Effect<PlatformAnswer, NoAnswer> => {
      const sent = json(body);
      return http.send({
        url: new URL(`/rest/socialActions/${encodedUrn(comment)}/comments`, settings.api),
        method: "POST",
        headers: { ...headers(accessToken), ...sent.headers },
        body: sent.body,
      });
    },
    /** A ugcPost's lifetime statistics (the SDK's finder lists shares only): the answer's body. */
    ugcPostStatistics: (accessToken: string, page: string, urn: string): Effect.Effect<unknown, Failed> =>
      failedOf(
        http.send({
          url: new URL(
            `/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodedUrn(page)}&ugcPosts=List(${encodedUrn(urn)})`,
            settings.api,
          ),
          method: "GET",
          headers: headers(accessToken),
          body: null,
        }),
      ).pipe(Effect.flatMap((answer) => Option.match(bodyOf(answer), { onNone: () => Effect.fail<Failed>({ _tag: "Unreadable" }), onSome: Effect.succeed }))),
    /** Bytes to an upload address LinkedIn gave: with the token to its own hosts only. */
    put: (accessToken: string | null, url: URL, body: Uint8Array) =>
      http.send({
        url,
        method: "PUT",
        headers: { "content-type": "application/octet-stream", ...(accessToken === null ? {} : { authorization: `Bearer ${accessToken}` }) },
        body,
        timeout: Duration.minutes(5),
      }),
    /** A large file to an upload address LinkedIn gave, streamed (`MediaFiles.streamOf`): never whole in memory. */
    putStream: <E>(accessToken: string | null, url: URL, upload: Upload<E>) =>
      http.send({
        url,
        method: "PUT",
        headers: { "content-type": "application/octet-stream", ...(accessToken === null ? {} : { authorization: `Bearer ${accessToken}` }) },
        body: null,
        stream: upload,
        timeout: Duration.minutes(15),
      }),
  };
};

/** An answer's JSON body, if it has one. */
const bodyOf = (answer: PlatformAnswer): Option.Option<unknown> => {
  try {
    return Option.some(JSON.parse(new TextDecoder().decode(answer.body)));
  } catch {
    return Option.none();
  }
};

/** An upload address from LinkedIn's answer, accepted only on LinkedIn's own hosts (or its API's origin, a fake's). */
export const uploadUrlOf = (value: string, api: URL): Effect.Effect<URL, MediaRefused> => {
  const url = URL.parse(value);
  const ours =
    url !== null &&
    (url.origin === api.origin || (url.protocol === "https:" && (url.hostname === "linkedin.com" || url.hostname.endsWith(".linkedin.com"))));
  return ours ? Effect.succeed(url) : Effect.fail(new MediaRefused({ code: "uploadUrlNotAllowed" }));
};

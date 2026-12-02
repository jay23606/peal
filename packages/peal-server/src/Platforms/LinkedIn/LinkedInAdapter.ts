import {
  createAccessToken,
  createPost,
  createSocialActionComment,
  deletePost,
  finalizeUploadVideo,
  findOrganizationAclsByRoleAssignee,
  findPostsByAuthor,
  getDocument,
  getOrganization,
  getUserinfo,
  getVideo,
  initializeUploadDocument,
  initializeUploadImage,
  initializeUploadVideo,
  updatePost,
} from "@distilled.cloud/linkedin/linkedin";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { LinkedInOptions } from "peal-domain-publishing/Rules/TargetOptions";
import { ownRefusalCodes } from "peal-domain-publishing/Send/RefusalCodes";
import type { Login } from "peal-domain-social-accounts/Platform";
import type { Secret } from "../../SocialAccounts/TokenVault.ts";
import type { CallRefusal, Grant, Outcome, PlatformAdapter, PublishCall, Reached, Renewed, ReplyCall } from "../Adapter.ts";
import { unanswered, unknownOutcome } from "../Exchange.ts";
import { CallNotes } from "../CallNotes.ts";
import { MediaFiles, streamOf } from "../MediaFiles.ts";
import { clientErrors, type OAuthClient, scopesOf, type TokenAnswer, TokenError } from "../OAuthCode.ts";
import { type NoAnswer, type PlatformAnswer, PlatformHttp } from "../PlatformHttp.ts";
import { ContentRefused } from "../Refusal/ContentRefused.ts";
import { MediaRefused } from "../Refusal/MediaRefused.ts";
import { SignInRefused } from "../Refusal/SignInRefused.ts";
import { TokenRefused } from "../Refusal/TokenRefused.ts";
import { Unavailable } from "../Refusal/Unavailable.ts";
import {
  type Answered,
  answeredOf,
  authorUrnOf,
  decoded,
  errorOf,
  type Failed,
  failedRefusal,
  isLinkedInError,
  isOrganization,
  linkedinRest,
  postUrn,
  refusalOf,
  reveal,
  TokenText,
  uploadUrlOf,
} from "./LinkedInRest.ts";
import type { LinkedInSettings } from "./LinkedInSettings.ts";
import { linkedinLookup } from "./LinkedInLookups.ts";
import type { Looks } from "../../Publishing/LookupsLive.ts";
import { littleTextOf } from "./LittleText.ts";

// LinkedIn, through two apps on one redirect: a member's profile (OpenID
// Connect and "Share on LinkedIn", self-serve) and the company pages a
// member administers (the Community Management API, which LinkedIn grants
// an app that has no other product). Both sign in with the authorization
// code and the client secret (no PKCE). Which app a sign-in goes through
// is the way in the member chose (`login`: `linkedinPage`, else the
// profile's app where it is registered; `capabilities.logins` offers those
// this server has); the app is kept with the state, and a token's
// account says which it was (a page's id is its URN). A page's token
// carries, as its account's `server`, the member it belongs to, whose
// calls LinkedIn counts. From the old server's `linkedin-authorizer.ts`,
// `linkedin-pages-authorizer.ts`, `linkedin-client.ts`,
// `linkedin-documents.ts`, `linkedin-confirmation.ts`,
// `linkedin-first-comment.ts` and `linkedin-refusal.ts`.
//
// Every call is the SDK's (`@distilled.cloud/linkedin`, `LinkedInRest.ts`),
// the token endpoint's included, but for the bytes sent to the upload
// addresses LinkedIn gives and the comment list `findReply` reads.
//
// Uploads: images through the Images API, videos through the Videos API in
// the parts it asks for (their ETags finalize it), PDFs through the
// Documents API; a video or document is processed before a post can show
// it. The post is one `createPost`, its URN in `x-restli-id`.
// LinkedIn has no idempotency key; a member's token cannot read posts back
// (`r_member_social` is closed), so a member's lost post stays unknown; a
// page's is looked for among the page's newest.

/** What a member's profile asks for: who they are, and posting as them. */
export const profileScopes = ["openid", "profile", "w_member_social"] as const;

/** What the pages' app asks for: posting as a page, reading its posts back, listing the member's pages and their statistics. */
export const pageScopes = ["r_organization_social", "rw_organization_admin", "w_organization_social"] as const;

/** Reading a page's comments and answering them, asked where the inbox reads LinkedIn. */
export const commentScopes = ["r_organization_social_feed", "w_organization_social_feed"] as const;

/** The roles that post a page's own updates. */
const postingRoles: ReadonlySet<string> = new Set(["ADMINISTRATOR", "CONTENT_ADMINISTRATOR"]);

// How many roles one call lists, and how many calls a sign-in makes at most.
const rolesPerPage = 100;
const rolePages = 10;
// How many pages a sign-in offers: each costs a call to read its name, of a member's hundred a day.
const offeredPages = 25;

const imageTypes: ReadonlySet<string> = new Set(["image/gif", "image/jpeg", "image/png"]);
// From the Videos API: MP4 of 75 KB to 500 MB.
const minVideoBytes = 75_000;
// When the token may not read a video or document back, how many looks before posting anyway.
const blindPolls = 6;
// How far LinkedIn's clock may be behind Peal's.
const clockSkew = Duration.minutes(1);
// A page's newest posts a look-up reads.
const recentPosts = 10;

const organizationUrn = /^urn:li:organization:(?<id>\d+)$/u;

/** The token endpoint's answer, as the SDK gives it (its tokens `Redacted`). */
const Token = Schema.Struct({
  access_token: TokenText,
  refresh_token: Schema.optional(TokenText),
  expires_in: Schema.optional(Schema.Number),
  scope: Schema.optional(Schema.String),
});

const UserInfo = Schema.Struct({
  sub: Schema.NonEmptyString,
  name: Schema.optional(Schema.String),
  given_name: Schema.optional(Schema.String),
  family_name: Schema.optional(Schema.String),
  picture: Schema.optional(Schema.String),
});

const Acls = Schema.Struct({
  elements: Schema.Array(
    Schema.Struct({
      organization: Schema.optional(Schema.String),
      organizationTarget: Schema.optional(Schema.String),
      role: Schema.String,
      roleAssignee: Schema.optional(Schema.String),
      state: Schema.String,
    }),
  ),
  paging: Schema.optional(Schema.Struct({ total: Schema.optional(Schema.Number) })),
});

const Organization = Schema.Struct({ localizedName: Schema.optional(Schema.String), vanityName: Schema.optional(Schema.String) });

const ImageUpload = Schema.Struct({ value: Schema.Struct({ image: Schema.NonEmptyString, uploadUrl: Schema.NonEmptyString }) });
const DocumentUpload = Schema.Struct({ value: Schema.Struct({ document: Schema.NonEmptyString, uploadUrl: Schema.NonEmptyString }) });
const UploadInstruction = Schema.Struct({ firstByte: Schema.Int, lastByte: Schema.Int, uploadUrl: Schema.NonEmptyString });
const VideoUpload = Schema.Struct({
  value: Schema.Struct({
    video: Schema.NonEmptyString,
    uploadToken: TokenText,
    uploadInstructions: Schema.NonEmptyArray(UploadInstruction),
  }),
});
const Processed = Schema.Struct({ status: Schema.String });
const RecentPosts = Schema.Struct({
  elements: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        commentary: Schema.optional(Schema.String),
        createdAt: Schema.optional(Schema.Number),
        lifecycleState: Schema.optional(Schema.String),
      }),
    ),
  ),
});

type UploadInstruction = typeof UploadInstruction.Type;

/** What a post shows besides its text, once uploaded and processed. */
type Content =
  | { readonly _tag: "Text" }
  | { readonly _tag: "Article"; readonly source: string; readonly title: string; readonly description: string | null; readonly thumbnail: string | null }
  | { readonly _tag: "Images"; readonly images: ReadonlyArray<{ readonly id: string; readonly altText: string }> }
  | { readonly _tag: "Document"; readonly document: string; readonly title: string }
  | { readonly _tag: "Video"; readonly video: string };

const optionsOf = (call: { readonly options: PublishCall["options"] }): LinkedInOptions | undefined =>
  call.options?.platform === "linkedin" ? call.options : undefined;

const visibilities = { public: "PUBLIC", connections: "CONNECTIONS", loggedIn: "LOGGED_IN" } as const;

const permalinkOf = (urn: string) => (postUrn.test(urn) ? `https://www.linkedin.com/feed/update/${urn}/` : null);

const altTextOf = (altText: string) => (altText.trim() === "" ? {} : { altText });

/** The `content` field of a post, from what it shows. */
const contentOf = (content: Content) => {
  switch (content._tag) {
    case "Text":
      return {};
    case "Article":
      return {
        content: {
          article: {
            source: content.source,
            title: content.title,
            ...(content.description === null ? {} : { description: content.description }),
            ...(content.thumbnail === null ? {} : { thumbnail: content.thumbnail }),
          },
        },
      };
    case "Images": {
      const [only, ...others] = content.images;
      return only !== undefined && others.length === 0
        ? { content: { media: { id: only.id, ...altTextOf(only.altText) } } }
        : { content: { multiImage: { images: content.images.map(({ id, altText }) => ({ id, ...altTextOf(altText) })) } } };
    }
    case "Document":
      return { content: { media: { id: content.document, title: content.title } } };
    case "Video":
      return { content: { media: { id: content.video } } };
  }
};

/** The parts of a video upload in order, covering the file, each starting where the last ended; none otherwise. */
const partsOf = (instructions: ReadonlyArray<UploadInstruction>, byteSize: number): ReadonlyArray<UploadInstruction> | null => {
  const sorted = instructions.toSorted((left, right) => left.firstByte - right.firstByte);
  const contiguous = sorted.every(
    (part, index) => part.lastByte >= part.firstByte && part.firstByte === (index === 0 ? 0 : (sorted[index - 1]?.lastByte ?? -1) + 1),
  );
  return contiguous && sorted.at(-1)?.lastByte === byteSize - 1 ? sorted : null;
};


/** A failed call's outcome as a result, so a step can decide on how it failed. */
const settled = <A>(call: Effect.Effect<A, Failed>) =>
  call.pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catch((failed: Failed) => Effect.succeed({ ok: false as const, failed })),
  );

/** The name of the token endpoint's refusal (`invalid_client`, `invalid_grant`), from its body. */
const tokenErrorOf = (failed: Answered): string | null =>
  Option.getOrNull(Option.map(Schema.decodeUnknownOption(TokenError)(failed.body), ({ error }) => error));

export const linkedinAdapter = (settings: LinkedInSettings) =>
  Effect.gen(function* () {
    const http = yield* PlatformHttp;
    const files = yield* MediaFiles;
    const notes = yield* CallNotes;
    const rest = linkedinRest(http, settings);
    const now = () => Date.now();

    /** The account a grant posts as: a member's OpenID subject, or a page's URN. */
    const accountOf = (secret: Secret) =>
      secret.account === undefined || secret.account.id === "" ? Effect.fail(new TokenRefused()) : Effect.succeed(secret.account.id);

    // --- Signing in -------------------------------------------------------

    /** The token endpoint (the SDK's `createAccessToken`), with the app's credentials in its form. */
    const tokenCall = (client: OAuthClient, fields: { readonly grant_type: string; readonly code?: string; readonly redirect_uri?: string; readonly refresh_token?: string }) =>
      createAccessToken({ ...fields, client_id: client.clientId, client_secret: client.clientSecret }).pipe(
        rest.sdk(null),
        Effect.flatMap(decoded(Token)),
        Effect.map(
          (token): TokenAnswer => ({
            access_token: reveal(token.access_token),
            ...(token.refresh_token === undefined ? {} : { refresh_token: reveal(token.refresh_token) }),
            ...(token.expires_in === undefined ? {} : { expires_in: token.expires_in }),
            ...(token.scope === undefined ? {} : { scope: token.scope }),
          }),
        ),
        Effect.flatMap((token) => (token.access_token === "" ? Effect.fail<Failed>({ _tag: "Unreadable" }) : Effect.succeed(token))),
      );

    const appOf = (login: Login | null): { readonly kind: "profiles" | "pages"; readonly client: OAuthClient } | null => {
      if (login === "linkedinPage" && settings.pages !== null) return { kind: "pages", client: settings.pages };
      if (login !== "linkedinPage" && settings.profiles !== null) return { kind: "profiles", client: settings.profiles };
      if (settings.pages !== null) return { kind: "pages", client: settings.pages };
      return null;
    };

    const askedOf = (kind: "profiles" | "pages"): ReadonlyArray<string> =>
      kind === "profiles" ? profileScopes : settings.inbox ? [...pageScopes, ...commentScopes] : pageScopes;

    const start = ({ state, redirectUri, login }: { readonly state: string; readonly redirectUri: string; readonly server: string | null; readonly login?: Login | null }) =>
      Effect.gen(function* () {
        const app = appOf(login ?? null);
        if (app === null) return yield* new SignInRefused({ reason: "failed" });
        const url = new URL(settings.authorization);
        url.search = new URLSearchParams({
          client_id: app.client.clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: askedOf(app.kind).join(" "),
          state,
        }).toString();
        // Without PKCE, what the callback needs is which app it was.
        return { url: url.href, kept: app.kind, server: null };
      });

    /** A sign-in's step LinkedIn did not take: no answer, down, or refused. */
    const signInRefusal = (failed: Failed): SignInRefused | Unavailable => {
      if (failed._tag === "NoAnswer") return unanswered(failed.noAnswer);
      if (failed._tag === "Unreadable") return new SignInRefused({ reason: "failed" });
      return failed.status === 429 || failed.status >= 500 ? new Unavailable({ code: `http${failed.status}` }) : new SignInRefused({ reason: "failed" });
    };

    const exchange = (client: OAuthClient, code: string, redirectUri: string) =>
      tokenCall(client, { code, grant_type: "authorization_code", redirect_uri: redirectUri }).pipe(
        Effect.mapError((failed) => {
          if (failed._tag !== "Answered") return signInRefusal(failed);
          const error = tokenErrorOf(failed);
          if (error !== null && clientErrors.has(error)) return new Unavailable({ code: "clientRefused" });
          return failed.status === 400 || failed.status === 401 ? new SignInRefused({ reason: "denied" }) : signInRefusal(failed);
        }),
      );

    const lifetimeOf = (token: TokenAnswer, at: DateTime.Utc) => {
      const expiresAt = DateTime.addDuration(at, Duration.seconds(token.expires_in !== undefined && token.expires_in > 0 ? token.expires_in : 60 * 86_400));
      return token.refresh_token === undefined || token.refresh_token === ""
        ? { _tag: "Expiring" as const, issuedAt: at, expiresAt }
        : // Renewed a week ahead: LinkedIn's refresh token lasts a year from the sign-in.
          { _tag: "Renewable" as const, expiresAt, renewAt: DateTime.subtractDuration(expiresAt, Duration.days(7)) };
    };

    const member = (client: OAuthClient, code: string, redirectUri: string) =>
      Effect.gen(function* () {
        const at = yield* DateTime.now;
        const token = yield* exchange(client, code, redirectUri);
        const scopes = scopesOf(token, profileScopes);
        if (!scopes.includes("w_member_social")) return yield* new SignInRefused({ reason: "denied" });
        const user = yield* getUserinfo({}).pipe(rest.sdk(token.access_token), Effect.flatMap(decoded(UserInfo)), Effect.mapError(signInRefusal));
        const name = (user.name ?? [user.given_name, user.family_name].filter((part) => part !== undefined).join(" ")).trim();
        const reached: Reached = {
          platformAccountId: user.sub,
          // Members have no handle the API gives: their name stands for it.
          handle: name === "" ? "LinkedIn member" : name,
          displayName: null,
          avatarUrl: user.picture ?? null,
          // Only partners get refresh tokens for profiles: Peal keeps none, and the member reconnects.
          secret: { accessToken: token.access_token, refreshToken: null, account: { id: user.sub, server: `urn:li:person:${user.sub}` } },
          lifetime: lifetimeOf({ ...token, refresh_token: undefined }, at),
          scopes,
        };
        return [reached];
      });

    /** The member's approved roles, a page at a time, to `paging.total` or an empty page. */
    const rolesOf = (accessToken: string) =>
      Effect.gen(function* () {
        const roles: Array<(typeof Acls.Type)["elements"][number]> = [];
        for (let page = 0; page < rolePages; page += 1) {
          const { elements, paging } = yield* findOrganizationAclsByRoleAssignee({ state: "APPROVED", count: rolesPerPage, start: roles.length }).pipe(
            rest.sdk(accessToken),
            Effect.flatMap(decoded(Acls)),
            Effect.mapError(signInRefusal),
          );
          roles.push(...elements);
          if (elements.length === 0 || roles.length >= (paging?.total ?? Number.POSITIVE_INFINITY)) break;
        }
        return roles;
      });

    const pages = (client: OAuthClient, code: string, redirectUri: string) =>
      Effect.gen(function* () {
        const at = yield* DateTime.now;
        const token = yield* exchange(client, code, redirectUri);
        const scopes = scopesOf(token, askedOf("pages"));
        // An app without the Community Management API gets a token that posts to no page.
        if (!scopes.includes("w_organization_social")) return yield* new SignInRefused({ reason: "denied" });
        const roles = yield* rolesOf(token.access_token);
        const owner = roles.find(({ roleAssignee }) => (roleAssignee ?? "").startsWith("urn:li:person:"))?.roleAssignee ?? null;
        const ids = [
          ...new Set(
            roles
              .filter(({ role, state }) => state === "APPROVED" && postingRoles.has(role))
              .flatMap(({ organization, organizationTarget }) => {
                const id = organizationUrn.exec(organization ?? "")?.groups?.["id"] ?? organizationUrn.exec(organizationTarget ?? "")?.groups?.["id"];
                return id === undefined ? [] : [id];
              }),
          ),
        ].slice(0, offeredPages);
        const reached: Array<Reached> = [];
        for (const id of ids) {
          // A page's name: its own entity, which its administrators read; its id when it shows none.
          const found = yield* getOrganization({ organizationId: id }).pipe(rest.sdk(token.access_token), Effect.flatMap(decoded(Organization)), Effect.option);
          const name = Option.getOrNull(Option.flatMap(found, ({ localizedName }) => Option.fromNullishOr(localizedName?.trim() || null)));
          const vanity = Option.getOrNull(Option.flatMap(found, ({ vanityName }) => Option.fromNullishOr(vanityName?.trim() || null)));
          reached.push({
            platformAccountId: `urn:li:organization:${id}`,
            handle: vanity ?? name ?? id,
            displayName: name,
            avatarUrl: null,
            secret: { accessToken: token.access_token, refreshToken: token.refresh_token ?? null, account: { id: `urn:li:organization:${id}`, server: owner } },
            lifetime: lifetimeOf(token, at),
            scopes,
          });
        }
        return reached;
      });

    const complete = ({ code, redirectUri, kept }: { readonly code: string; readonly redirectUri: string; readonly kept: string }) =>
      Effect.gen(function* () {
        const app = appOf(kept === "pages" ? "linkedinPage" : "linkedinProfile");
        if (app === null || app.kind !== kept) return yield* new SignInRefused({ reason: "failed" });
        return app.kind === "pages" ? yield* pages(app.client, code, redirectUri) : yield* member(app.client, code, redirectUri);
      });

    /**
     * A page's token, renewed with the refresh token an app LinkedIn
     * approved for it gets (a year from the sign-in, which a refresh does
     * not extend). A member's profile has none: refused, the member
     * reconnects. A refusal naming the operator's app, an outage or no
     * answer keeps the set.
     */
    const renew = (grant: Grant) =>
      Effect.gen(function* () {
        const refreshToken = grant.secret.refreshToken;
        const account = grant.secret.account?.id ?? "";
        if (refreshToken === null || refreshToken === "" || !isOrganization(account) || settings.pages === null) return yield* new TokenRefused();
        const at = yield* DateTime.now;
        const token = yield* tokenCall(settings.pages, { grant_type: "refresh_token", refresh_token: refreshToken }).pipe(
          Effect.mapError((failed) => {
            if (failed._tag === "NoAnswer") return unanswered(failed.noAnswer);
            // The refresh token still works: an answer that cannot be read is tried again later.
            if (failed._tag === "Unreadable") return new Unavailable({ code: "unreadableAnswer" });
            if (failed.status === 429 || failed.status >= 500) return new Unavailable({ code: `http${failed.status}` });
            const error = tokenErrorOf(failed);
            if (error !== null && clientErrors.has(error)) return new Unavailable({ code: "clientRefused" });
            // Only LinkedIn's OAuth refusal, or a 400 or 401, is the refresh token's; another status is something on the way.
            return error !== null || failed.status === 400 || failed.status === 401 ? new TokenRefused() : new Unavailable({ code: `http${failed.status}` });
          }),
        );
        const renewed: Renewed = {
          secret: { ...grant.secret, accessToken: token.access_token, refreshToken: token.refresh_token ?? refreshToken },
          lifetime: lifetimeOf({ ...token, refresh_token: token.refresh_token ?? refreshToken }, at),
          scopes: scopesOf(token, grant.secret.scopes ?? pageScopes),
        };
        return renewed;
      });

    // --- Publishing -------------------------------------------------------

    const asMedia = (failed: Failed): CallRefusal => failedRefusal(failed, "media", now());

    /** Bytes sent to an upload address: a 2xx, or what LinkedIn's refusal means. */
    const sentBytes = (sent: Effect.Effect<PlatformAnswer, NoAnswer>) =>
      sent.pipe(
        Effect.mapError(unanswered),
        Effect.flatMap((answer) =>
          answer.status >= 200 && answer.status < 300 ? Effect.succeed(answer) : Effect.fail(refusalOf(answeredOf(answer, now()), "media", now())),
        ),
      );

    const uploadImage = (secret: Secret, owner: string, workspaceId: PublishCall["workspaceId"], attached: PublishCall["media"][number]) =>
      Effect.gen(function* () {
        const file = yield* files.deliver({ workspaceId, assetId: attached.assetId });
        if (file.kind !== "image" || !imageTypes.has(file.contentType)) return yield* new MediaRefused({ code: "unsupportedType" });
        const { value } = yield* initializeUploadImage({ initializeUploadRequest: { owner } }).pipe(
          rest.sdk(secret.accessToken),
          Effect.flatMap(decoded(ImageUpload)),
          Effect.mapError(asMedia),
        );
        const url = yield* uploadUrlOf(value.uploadUrl, settings.api);
        yield* sentBytes(rest.put(secret.accessToken, url, yield* files.bytes(file)));
        return { id: value.image, altText: attached.altText };
      });

    /** Waits while LinkedIn processes a video or document; a token that may not read it back waits a little, then goes. */
    const processed = (read: Effect.Effect<unknown, Failed>) =>
      Effect.gen(function* () {
        let unread = 0;
        for (let poll = 0; poll < settings.processingPolls; poll += 1) {
          const answer = yield* settled(read.pipe(Effect.flatMap(decoded(Processed))));
          if (!answer.ok && answer.failed._tag === "Answered" && answer.failed.status === 403) {
            unread += 1;
            if (unread >= blindPolls) return;
          } else if (!answer.ok) {
            return yield* asMedia(answer.failed);
          } else {
            const { status } = answer.value;
            if (status === "AVAILABLE") return;
            if (status === "PROCESSING_FAILED") return yield* new MediaRefused({ code: "processingFailed" });
          }
          yield* Effect.sleep(settings.processingPoll);
        }
        return yield* new Unavailable({ code: "mediaProcessing" });
      });

    const uploadVideo = (secret: Secret, owner: string, file: Parameters<MediaFiles["Service"]["bytes"]>[0]) =>
      Effect.scoped(
        Effect.gen(function* () {
          // One of the process's upload slots for the whole file, held until the upload ends.
          yield* files.hold(file);
          if (file.contentType !== "video/mp4") return yield* new MediaRefused({ code: "unsupportedType" });
          if (file.byteSize < minVideoBytes) return yield* new MediaRefused({ code: "tooSmall" });
          const { value } = yield* initializeUploadVideo({
            initializeUploadRequest: { owner, fileSizeBytes: file.byteSize, uploadCaptions: false, uploadThumbnail: false },
          }).pipe(rest.sdk(secret.accessToken), Effect.flatMap(decoded(VideoUpload)), Effect.mapError(asMedia));
          const parts = partsOf(value.uploadInstructions, file.byteSize);
          if (parts === null) return yield* new Unavailable({ code: "uploadPlan" });
          const etags: Array<string> = [];
          for (const part of parts) {
            // One part read, sent to its presigned address (no token: it is LinkedIn's storage), dropped.
            const bytes = yield* files.slice(file, { start: part.firstByte, end: part.lastByte + 1 });
            const url = yield* uploadUrlOf(part.uploadUrl, settings.api);
            const sent = yield* rest.put(null, url, bytes).pipe(Effect.mapError(unanswered));
            if (sent.status < 200 || sent.status >= 300) {
              // A presigned address refused or expired, or LinkedIn busy: a new upload gets new ones.
              return yield* sent.status >= 500 || [401, 403, 408, 409, 429].includes(sent.status)
                ? new Unavailable({ code: `http${sent.status}` })
                : new MediaRefused({ code: `http${sent.status}` });
            }
            const etag = sent.headers["etag"];
            if (etag === undefined) return yield* new Unavailable({ code: "noEtag" });
            etags.push(etag);
          }
          yield* finalizeUploadVideo({ finalizeUploadRequest: { video: value.video, uploadToken: value.uploadToken, uploadedPartIds: etags } }).pipe(
            rest.sdk(secret.accessToken),
            Effect.mapError(asMedia),
          );
          yield* processed(getVideo({ videoId: value.video }).pipe(rest.sdk(secret.accessToken)));
          return value.video;
        }),
      );

    const uploadDocument = (secret: Secret, owner: string, file: Parameters<MediaFiles["Service"]["bytes"]>[0]) =>
      Effect.gen(function* () {
        if (file.contentType !== "application/pdf") return yield* new MediaRefused({ code: "unsupportedType" });
        const { value } = yield* initializeUploadDocument({ initializeUploadRequest: { owner } }).pipe(
          rest.sdk(secret.accessToken),
          Effect.flatMap(decoded(DocumentUpload)),
          Effect.mapError(asMedia),
        );
        const url = yield* uploadUrlOf(value.uploadUrl, settings.api);
        // Streamed, after one of the process's upload slots is taken: a document may be 100 MB.
        const stored = yield* Effect.scoped(
          files.hold(file).pipe(Effect.andThen(rest.putStream(secret.accessToken, url, streamOf(files, file)))),
        ).pipe(Effect.mapError((failed) => (failed._tag === "NoAnswer" ? unanswered(failed) : failed)));
        if (stored.status < 200 || stored.status >= 300) return yield* refusalOf(answeredOf(stored, now()), "media", now());
        yield* processed(getDocument({ documentId: value.document }).pipe(rest.sdk(secret.accessToken)));
        return value.document;
      });

    /** Uploads what the post shows: a link's card (one image at most), one document, one video, or images. */
    const contentFor = (call: PublishCall, owner: string) =>
      Effect.gen(function* () {
        const secret = call.grant.secret;
        const options = optionsOf(call);
        if (options?.linkUrl !== undefined && options.linkTitle !== undefined) {
          const [first, ...others] = call.media;
          if (others.length > 0) return yield* new ContentRefused({ code: "linkWithMedia" });
          const thumbnail = first === undefined ? null : (yield* uploadImage(secret, owner, call.workspaceId, first)).id;
          const description = options.linkDescription?.trim() ?? "";
          const article: Content = {
            _tag: "Article",
            source: options.linkUrl,
            title: options.linkTitle,
            description: description === "" ? null : description,
            thumbnail,
          };
          return article;
        }
        if (call.media.length === 0) return { _tag: "Text" } satisfies Content;
        const delivered = [];
        for (const attached of call.media) delivered.push({ attached, file: yield* files.deliver({ workspaceId: call.workspaceId, assetId: attached.assetId }) });
        const [first] = delivered;
        if (first !== undefined && delivered.some(({ file }) => file.kind === "document")) {
          if (delivered.length !== 1) return yield* new MediaRefused({ code: "documentWithOtherMedia" });
          const title = options?.documentTitle?.trim() || first.file.fileName;
          return { _tag: "Document", document: yield* uploadDocument(secret, owner, first.file), title } satisfies Content;
        }
        if (first !== undefined && delivered.some(({ file }) => file.kind === "video")) {
          if (delivered.length !== 1) return yield* new MediaRefused({ code: "videoWithOtherMedia" });
          return { _tag: "Video", video: yield* uploadVideo(secret, owner, first.file) } satisfies Content;
        }
        const images = [];
        for (const { attached } of delivered) images.push(yield* uploadImage(secret, owner, call.workspaceId, attached));
        return { _tag: "Images", images } satisfies Content;
      });

    const commentaryOf = (call: PublishCall) => littleTextOf(call.text, optionsOf(call)?.mentions ?? []);

    /** A write that may have landed: no answer that may have left, LinkedIn failing, or an answer the SDK cannot read is unknown. */
    const madeOutcome = (failed: Failed): Effect.Effect<Outcome, CallRefusal> => {
      if (failed._tag === "NoAnswer") return unknownOutcome(failed.noAnswer);
      if (failed._tag === "Unreadable") return Effect.succeed({ _tag: "Unknown", reason: "unreadableResponse" });
      if (failed.status >= 500) return Effect.succeed({ _tag: "Unknown", reason: "noResponse" });
      return Effect.fail(refusalOf(failed, "post", now()));
    };

    /**
     * The step that makes the post visible: `createPost`. No answer,
     * a 5xx, or a 201 without its URN may mean it is live: unknown, never
     * sent again.
     */
    const publish = (call: PublishCall) =>
      Effect.gen(function* () {
        const account = yield* accountOf(call.grant.secret);
        const author = authorUrnOf(account);
        // A thread goes on as the post's comments, a page's own; a profile takes none.
        if (call.replyTo !== null) return yield* new ContentRefused({ code: ownRefusalCodes.partsNotSupported });
        const content = yield* contentFor(call, author);
        const options = optionsOf(call);
        // Noted before the visible step goes: a resume that finds no note knows nothing went.
        yield* notes.note(call.idempotencyKey, "post");
        const made = yield* settled(
          createPost({
            author,
            commentary: commentaryOf(call),
            visibility: visibilities[options?.visibility ?? "public"],
            distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
            lifecycleState: "PUBLISHED",
            isReshareDisabledByAuthor: options?.disableReshare === true,
            ...contentOf(content),
          }).pipe(rest.sdk(call.grant.secret.accessToken)),
        );
        if (!made.ok) return yield* madeOutcome(made.failed);
        const urn = made.value.xRestliId?.trim() ?? "";
        if (urn === "") return { _tag: "Unknown", reason: "unreadableResponse" } satisfies Outcome;
        return { _tag: "Live", platformPostId: urn, permalink: permalinkOf(urn) } satisfies Outcome;
      });

    /**
     * A page's post whose answer was lost is looked for among the page's
     * newest (the Posts API's `author` finder): the only one made since
     * the call started whose commentary is the very text sent. A member's
     * token cannot read posts back, and a post without words looks like
     * any other: unknown, never sent again.
     */
    const resume = (call: PublishCall) =>
      Effect.gen(function* () {
        const unknown: Outcome = { _tag: "Unknown", reason: "noResponse" };
        // No note: the call stopped before the post was sent, which is safe to send now.
        if (Option.isNone(yield* notes.read(call.idempotencyKey))) return yield* publish(call);
        const account = yield* accountOf(call.grant.secret);
        const sent = commentaryOf(call);
        if (!isOrganization(account) || sent.trim() === "") return unknown;
        const answer = yield* settled(
          findPostsByAuthor({ author: account, count: recentPosts, sortBy: "CREATED" }).pipe(
            rest.sdk(call.grant.secret.accessToken),
            Effect.flatMap(decoded(RecentPosts)),
          ),
        );
        if (!answer.ok) {
          return answer.failed._tag === "Answered" && answer.failed.status === 401 && isLinkedInError(answer.failed) ? yield* new TokenRefused() : unknown;
        }
        const since = DateTime.toEpochMillis(DateTime.subtractDuration(call.startedAt, clockSkew));
        const found = (answer.value.elements ?? []).filter(
          (post) => (post.commentary ?? "") === sent && (post.createdAt ?? 0) >= since && (post.lifecycleState ?? "PUBLISHED") === "PUBLISHED",
        );
        const [only, ...others] = found;
        if (only === undefined || others.length > 0) return unknown;
        return { _tag: "Live", platformPostId: only.id, permalink: permalinkOf(only.id) } satisfies Outcome;
      });

    /**
     * A change that may have gone through is made again by its run: deleting and editing twice are safe.
     * A 2xx the SDK cannot read is done all the same. Anything else is `refused`'s to say.
     */
    const changed = <A>(call: Effect.Effect<A, Failed>, refused: (failed: Answered) => Effect.Effect<{ readonly alreadyGone: boolean }, CallRefusal>) =>
      settled(call).pipe(
        Effect.flatMap((answer) => {
          if (answer.ok) return Effect.succeed({ alreadyGone: false });
          const { failed } = answer;
          if (failed._tag === "NoAnswer") return failed.noAnswer.sent === "unsent" ? Effect.fail(unanswered(failed.noAnswer)) : Effect.die(failed.noAnswer);
          if (failed._tag === "Unreadable") return Effect.succeed({ alreadyGone: false });
          return refused(failed);
        }),
      );

    const remove = (change: { readonly grant: Grant; readonly platformPostId: string }) =>
      Effect.gen(function* () {
        if (!postUrn.test(change.platformPostId)) return yield* new ContentRefused({ code: "invalidPlatformId" });
        return yield* changed(deletePost({ postId: change.platformPostId }).pipe(rest.sdk(change.grant.secret.accessToken)), (failed) =>
          // Only LinkedIn's own 404 says the post is gone; one from something on the way says nothing.
          failed.status === 404
            ? isLinkedInError(failed)
              ? Effect.succeed({ alreadyGone: true })
              : Effect.fail(new Unavailable({ code: "http404" }))
            : Effect.fail(refusalOf(failed, "post", now())),
        );
      });

    /** Replaces a post's commentary (`PARTIAL_UPDATE`), its other fields as they are. */
    const edit = (change: { readonly grant: Grant; readonly platformPostId: string; readonly text: string }) =>
      Effect.gen(function* () {
        if (!postUrn.test(change.platformPostId)) return yield* new ContentRefused({ code: "invalidPlatformId" });
        yield* changed(
          updatePost({ postId: change.platformPostId, patch: { _set: { commentary: littleTextOf(change.text) } } }).pipe(rest.sdk(change.grant.secret.accessToken)),
          (failed) => Effect.fail(refusalOf(failed, "post", now())),
        );
      });

    /** The page's own comment under its post (the Comments API), as the page. A profile takes none, and nothing is reposted. */
    const reply = (call: ReplyCall) =>
      Effect.gen(function* () {
        const account = yield* accountOf(call.grant.secret);
        if (call.kind === "repost" || !isOrganization(account)) return yield* new ContentRefused({ code: ownRefusalCodes.partsNotSupported });
        if (!postUrn.test(call.platformPostId)) return yield* new ContentRefused({ code: "invalidPlatformId" });
        yield* notes.note(call.idempotencyKey, "comment");
        const made = yield* settled(
          createSocialActionComment({ socialActionId: call.platformPostId, actor: account, object: call.platformPostId, message: { text: call.text ?? "" } }).pipe(
            rest.sdk(call.grant.secret.accessToken),
          ),
        );
        if (!made.ok) {
          const { failed } = made;
          if (failed._tag === "Answered" && failed.status === 401) return yield* isLinkedInError(failed) ? new TokenRefused() : new Unavailable({ code: "http401" });
          // About the page role or the body, never a token to renew.
          if (failed._tag === "Answered" && failed.status === 403) return yield* new ContentRefused({ code: errorOf(failed).code ?? "permissionDenied" });
          return yield* madeOutcome(failed);
        }
        const given = made.value.commentUrn?.trim() || null;
        const header = made.value.xRestliId?.trim() ?? "";
        const urn = given ?? (header === "" ? null : header.startsWith("urn:") ? header : `urn:li:comment:(${call.platformPostId},${header})`);
        if (urn === null) return { _tag: "Unknown", reason: "unreadableResponse" } satisfies Outcome;
        return { _tag: "Live", platformPostId: urn, permalink: null } satisfies Outcome;
      });

    /** Looks the comment up among the post's: the page's own with the text sent, made since the call started; else unknown. */
    const findReply = (call: ReplyCall) =>
      Effect.gen(function* () {
        const unknown: Outcome = { _tag: "Unknown", reason: "noResponse" };
        const account = yield* accountOf(call.grant.secret);
        if (call.kind === "repost" || !isOrganization(account)) return unknown;
        if (Option.isNone(yield* notes.read(call.idempotencyKey))) return yield* reply(call);
        const listed = yield* rest.comments(call.grant.secret.accessToken, call.platformPostId, 0, 100).pipe(Effect.option);
        if (Option.isNone(listed)) return unknown;
        const since = DateTime.toEpochMillis(DateTime.subtractDuration(call.startedAt, clockSkew));
        const found = listed.value.elements.filter(
          (comment) => comment.actor === account && (comment.message?.text ?? "") === (call.text ?? "") && (comment.created?.time ?? 0) >= since,
        );
        const [only, ...others] = found;
        const urn = only?.commentUrn ?? only?.id;
        if (urn === undefined || others.length > 0) return unknown;
        return { _tag: "Live", platformPostId: urn, permalink: null } satisfies Outcome;
      });

    const adapter: PlatformAdapter & Looks = {
      platform: "linkedin",
      // The composer's lookups: a page a page's post names.
      lookup: yield* linkedinLookup(settings),
      capabilities: {
        server: false,
        threads: false,
        maxMedia: 20,
        lookUp: true,
        // The ways in this server has, the profile's first.
        logins: [
          ...(settings.profiles === null ? [] : (["linkedinProfile"] as const)),
          ...(settings.pages === null ? [] : (["linkedinPage"] as const)),
        ],
      },
      signIn: { _tag: "Redirect", start, complete },
      renew,
      publish,
      resume,
      remove,
      edit,
      reply,
      findReply,
    };
    return adapter;
  });

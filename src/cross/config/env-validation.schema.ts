import * as Joi from 'joi';
import { EnvNames, PipelineDefaults } from '../common/constants';

const stringRequiredInProduction = (devDefault: string) =>
  Joi.string().when(EnvNames.NODE_ENV, {
    is: 'production',
    then: Joi.string().required(),
    otherwise: Joi.string().default(devDefault),
  });

// Same rule, for a variable whose dev default is a placeholder committed in
// .env.example rather than a real working value. Production must reject the
// placeholder outright: `.required()` alone waves it through, because the
// variable *is* set — it is just published in the repo, so an operator who
// copies the example file verbatim signs every token with a secret anyone with
// repo access can read.
const secretRequiredInProduction = (placeholder: string) =>
  Joi.string().when(EnvNames.NODE_ENV, {
    is: 'production',
    then: Joi.string().required().invalid(placeholder).messages({
      'any.invalid':
        '{{#label}} must not be the placeholder value committed in .env.example',
    }),
    otherwise: Joi.string().default(placeholder),
  });

const ADMIN_PASSWORD_MIN_LENGTH = 16;

// MySQL MEDIUMBLOB tops out at 16,777,215 bytes. The limit an operator may set
// stays under it: a snapshot the column cannot hold fails at the write, after
// the DVR round trip and the detection call have already been paid for.
const MEDIUMBLOB_MAX_BYTES = 16_777_215;

const ENCRYPTION_KEY_BYTES = 32;

// Committed in .env.example so a fresh clone boots. That is exactly why
// production must not accept it: an operator who copies the example file
// verbatim would encrypt every DVR password under a key published in the repo,
// and a 32-byte length check alone waves it through.
const DEV_PLACEHOLDER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

const encryptionKeySchema = () =>
  Joi.string()
    .base64()
    .custom((value: string, helpers) =>
      Buffer.from(value, 'base64').length === ENCRYPTION_KEY_BYTES
        ? value
        : helpers.error('key.length'),
    )
    .messages({
      'key.length': `{{#label}} must decode to exactly ${ENCRYPTION_KEY_BYTES} bytes`,
      'key.placeholder':
        '{{#label}} must not be the placeholder key committed in .env.example',
    });

// The placeholder is rejected by its decoded bytes, and against the dev default
// this schema was actually given. A base64 string comparison would catch one
// spelling of four: the last base64 character of a 32-byte value carries two
// unconstrained padding bits, so `A...A=`, `A...B=`, `A...C=` and `A...D=` all
// decode to the same all-zero key.
const base64KeyRequiredInProduction = (devDefault: string) => {
  const devDefaultBytes = Buffer.from(devDefault, 'base64');
  return encryptionKeySchema().when(EnvNames.NODE_ENV, {
    is: 'production',
    then: Joi.string()
      .required()
      .custom((value: string, helpers) =>
        Buffer.from(value, 'base64').equals(devDefaultBytes)
          ? helpers.error('key.placeholder')
          : value,
      ),
    otherwise: Joi.string().default(devDefault),
  });
};

/** One rung of the poll cadence ladder: whole seconds, at most an hour apart. */
const POLL_CADENCE_MIN = 1;
const POLL_CADENCE_MAX = 3600;
const pollCadenceSeconds = (seconds: number) =>
  Joi.number()
    .integer()
    .min(POLL_CADENCE_MIN)
    .max(POLL_CADENCE_MAX)
    .default(seconds);

/**
 * The recorder's idle beat lands about every 9.5 seconds, so anything at or
 * under that reconnects between two beats that were never missed — a permanent
 * reconnect loop against a recorder that is perfectly healthy. Fifteen leaves
 * room for one late beat and still catches a dead socket inside two.
 */
const POLL_CADENCE_MIN_IDLE_SECONDS = 15;

export const envValidationSchema = Joi.object({
  [EnvNames.NODE_ENV]: Joi.string()
    .valid('development', 'test', 'production')
    .default('development'),
  [EnvNames.PORT]: Joi.number().port().default(3000),
  [EnvNames.CORS_ORIGINS]: Joi.string().default(
    'http://localhost:5173,http://localhost:8443',
  ),
  [EnvNames.LOG_LEVEL]: Joi.string().default('info'),

  [EnvNames.JWT_SECRET]: secretRequiredInProduction('change-me'),
  [EnvNames.JWT_EXPIRES_IN]: Joi.string().default('15m'),
  [EnvNames.JWT_REFRESH_SECRET]: secretRequiredInProduction('change-me-too'),
  [EnvNames.JWT_REFRESH_EXPIRES_IN]: Joi.string().default('7d'),
  [EnvNames.ADMIN_EMAIL]: Joi.string()
    .email({ tlds: { allow: false } })
    .default('admin@example.com'),
  // The seed builds a profile-complete, active admin that owns the space and holds the admin
  // membership. Leaving this unset in production would publish that account under the placeholder
  // password committed in .env.example, so production must supply a real one.
  [EnvNames.ADMIN_PASSWORD]: Joi.string().when(EnvNames.NODE_ENV, {
    is: 'production',
    then: Joi.string().min(ADMIN_PASSWORD_MIN_LENGTH).required(),
    otherwise: Joi.string().default('change-me'),
  }),

  [EnvNames.DATABASE_URL]: secretRequiredInProduction(
    'mysql://USER:PASSWORD@127.0.0.1:3306/tu-seguridad',
  ),
  [EnvNames.DATABASE_URL_TEST]: Joi.string().default(
    'mysql://USER:PASSWORD@127.0.0.1:3306/tu-seguridad-test',
  ),
  [EnvNames.SHADOW_DATABASE_URL]: Joi.string().optional(),
  [EnvNames.DVR_PASSWORD_ENCRYPTION_KEY]:
    base64KeyRequiredInProduction(DEV_PLACEHOLDER_KEY),

  [EnvNames.FACE_AUTH_API_URL]: stringRequiredInProduction(
    'https://api.face-auth.me',
  ),
  [EnvNames.FACE_AUTH_DOMAIN]: secretRequiredInProduction('change-me'),
  // The tenant's long-lived client token. It is not what a protected endpoint
  // accepts: it is exchanged at `/api/v1/auth/authorize` for a short-lived
  // session token, and only that one is sent as `Fa-Token`.
  [EnvNames.FACE_AUTH_CLIENT_TOKEN]: secretRequiredInProduction('change-me'),
  [EnvNames.DETECT_TIMEOUT_MS]: Joi.number().default(10000),

  [EnvNames.DVR_TIMEOUT_MS]: Joi.number().default(5000),
  // RTSP is a different service on a different port from the ISAPI base URL, and
  // the recorder row stores only the HTTP one. A knob rather than a column
  // because a space owns exactly one recorder today and none of them moves 554.
  [EnvNames.DVR_RTSP_PORT]: Joi.number().port().default(554),
  // The sub-stream by default: the dashboard plays this in a hover-sized box,
  // and the recorder's uplink carries every viewer. `main` is there for the day
  // a full-frame view needs the native resolution.
  [EnvNames.DVR_RTSP_STREAM]: Joi.string().valid('main', 'sub').default('sub'),

  // Event-driven capture is opt-in like POLLING_ENABLED and MEDIAMTX_ENABLED —
  // it opens a socket to the recorder and holds it open, and a developer who
  // pulls this branch must not start talking to an appliance because the
  // process booted. Off, the poll alone drives captures exactly as before.
  [EnvNames.DVR_EVENTS_ENABLED]: Joi.boolean().default(false),
  // Floor between two event-driven captures of the same camera. The recorder
  // repeats `VMD active` for as long as motion lasts and never sends an
  // "inactive" — one person walking past produced 5 pulses in under 10 seconds
  // — and the scheduler's in-flight guard refuses only *overlap*, not
  // *repetition*, so without this floor one person is five captures and five
  // detection POSTs. Default 5 matches the detection rung: the event path never
  // polls a camera faster than the ladder already would once somebody is
  // confirmed in frame. A plain default, deliberately not a `Joi.ref` to
  // POLLING_DETECTION_SECONDS, so lowering the poll cannot silently loosen this
  // too. The floor is 1, not 0, because 0 against an IP-throttled detector is
  // the `429` storm this repo has already had (`plans/05` §2.5).
  [EnvNames.DVR_EVENTS_DEBOUNCE_SECONDS]: pollCadenceSeconds(5),
  // Silence that means the connection is dead. The recorder's idle heartbeat
  // lands roughly every 9.5 seconds, so this is three missed beats; the floor
  // sits above one beat so a value cannot be set that reconnects between two
  // heartbeats that were never actually missed. This is the only liveness
  // signal a half-open socket gives.
  [EnvNames.DVR_EVENTS_IDLE_SECONDS]: Joi.number()
    .integer()
    .min(POLL_CADENCE_MIN_IDLE_SECONDS)
    .max(3600)
    .default(30),

  [EnvNames.POLLING_ENABLED]: Joi.boolean().default(false),
  // The poll cadence ladder. A camera moves between the three depending on what
  // its last frame showed, and the scheduler's single interval runs at the
  // shortest of them — there is deliberately no separate base-tick knob to get
  // out of step with these. With DVR_EVENTS_ENABLED on, the event listener
  // drives captures and this passive rung becomes a watchdog rather than the
  // primary path, so its own default moves to 300 — a flat change to 300 would
  // regress any deployment that upgrades without turning events on, 20× less
  // responsive with nothing replacing the poll. POLLING_ACTIVE_SECONDS and
  // POLLING_DETECTION_SECONDS are unchanged, and the tick still runs at
  // min(...) of the three — 5 seconds, so the base tick does not move.
  [EnvNames.POLLING_PASSIVE_SECONDS]: Joi.number()
    .integer()
    .min(POLL_CADENCE_MIN)
    .max(POLL_CADENCE_MAX)
    .when(EnvNames.DVR_EVENTS_ENABLED, {
      is: true,
      then: Joi.number().default(300),
      otherwise: Joi.number().default(15),
    }),
  [EnvNames.POLLING_ACTIVE_SECONDS]: pollCadenceSeconds(10),
  [EnvNames.POLLING_DETECTION_SECONDS]: pollCadenceSeconds(5),
  // How many cameras one tick polls at a time. The tick used to await each
  // camera in turn, so a cycle cost the sum of every camera's poll and the
  // cadences above became unreachable well before the recorder was saturated.
  // Bounded rather than unbounded because every poll is one ISAPI capture on
  // the space's recorder plus one detection POST upstream, and a whole estate
  // firing at once is how both get knocked over. `1` restores the serial tick.
  [EnvNames.POLLING_CONCURRENCY]: Joi.number()
    .integer()
    .min(1)
    .max(64)
    .default(4),
  [EnvNames.SNAPSHOT_TIMEOUT_MS]: Joi.number().default(5000),
  // Extra attempts at a capture whose connection died or timed out. Answers
  // from the recorder are never retried, so this only ever costs time on a
  // recorder that gave none. `0` restores the single-attempt behaviour.
  [EnvNames.DVR_CAPTURE_RETRIES]: Joi.number()
    .integer()
    .min(0)
    .max(5)
    .default(1),
  [EnvNames.SNAPSHOT_MAX_BYTES]: Joi.number()
    .integer()
    .min(1024)
    .max(MEDIUMBLOB_MAX_BYTES)
    .default(2_000_000),
  // Minimum seconds between live-frame writes for one camera on the poll path.
  // The poll used to rewrite that MEDIUMBLOB every tick, which is one BLOB
  // write per camera per cadence rung with no retention to clean it up. Zero
  // restores that behaviour, so it does not reuse `pollCadenceSeconds`, whose
  // floor is one second. The manual capture route is never throttled.
  [EnvNames.SNAPSHOT_LIVE_WRITE_SECONDS]: Joi.number()
    .integer()
    .min(0)
    .max(3600)
    .default(300),
  // Whether the raw capture is kept alongside the annotated evidence frame.
  // Off by default: it doubles the blob volume of the highest-volume table, and
  // the annotated frame is what the alert email and the dashboard read. On when
  // the detector's own recall is under audit — re-running history against the
  // upstream is only exact on the untouched pixels.
  [EnvNames.SNAPSHOT_KEEP_RAW]: Joi.boolean().default(false),
  [EnvNames.SNAPSHOT_KEEP_MISSES]: Joi.boolean().default(false),
  // Entry confirmation: `ENTER_HITS_REQUIRED` of the last `ENTER_WINDOW_POLLS`
  // frames must have put an anchor inside the area. A window rather than a run
  // of consecutive hits because the upstream detector drops single frames of a
  // subject that never left — measured at a 3% per-frame hit rate on an IR
  // night scene, where two consecutive hits are unreachable. Equal values
  // reproduce the old consecutive rule exactly.
  [EnvNames.ENTER_HITS_REQUIRED]: Joi.number()
    .integer()
    .min(1)
    .default(PipelineDefaults.ENTER_HITS_REQUIRED),
  [EnvNames.ENTER_WINDOW_POLLS]: Joi.number()
    .integer()
    .min(1)
    .default(PipelineDefaults.ENTER_WINDOW_POLLS)
    .min(Joi.ref(EnvNames.ENTER_HITS_REQUIRED)),
  [EnvNames.EXIT_CONSECUTIVE_POLLS]: Joi.number()
    .integer()
    .min(1)
    .default(PipelineDefaults.EXIT_CONSECUTIVE_POLLS),

  // Seconds before the same camera, zone and alert type can raise a second
  // alert. Ships at `0`, the pre-cooldown behaviour, so nothing an operator
  // already tuned changes under them: the honest window is a product decision
  // about how often a person is willing to be told the same thing.
  [EnvNames.ALERT_COOLDOWN_SECONDS]: Joi.number()
    .integer()
    .min(0)
    .max(3600)
    .default(0),

  [EnvNames.THROTTLE_TTL_SECONDS]: Joi.number().default(1),
  [EnvNames.THROTTLE_LIMIT]: Joi.number().default(10),

  // The interactive docs are a full inventory of the routes, their bodies and
  // their failure codes. That is exactly what a developer needs and exactly
  // what a stranger should not be handed, so the default flips with the
  // environment rather than being one value an operator has to remember.
  [EnvNames.SWAGGER_ENABLED]: Joi.boolean().when(EnvNames.NODE_ENV, {
    is: 'production',
    then: Joi.boolean().default(false),
    otherwise: Joi.boolean().default(true),
  }),

  // Retention deletes rows, so it is off unless an operator turns it on — the
  // opposite default from every other switch here. A developer who pulls this
  // branch must not find their local history pruned because the process
  // happened to be running at three in the morning.
  [EnvNames.RETENTION_ENABLED]: Joi.boolean().default(false),
  [EnvNames.RETENTION_TOKEN_DAYS]: Joi.number().integer().min(1).default(30),
  [EnvNames.RETENTION_INVITATION_DAYS]: Joi.number()
    .integer()
    .min(1)
    .default(30),
  [EnvNames.RETENTION_SNAPSHOT_DAYS]: Joi.number().integer().min(1).default(90),
  // Login and stream-watch rows feed the 12-month members chart, so keep a bit more.
  [EnvNames.RETENTION_ACTIVITY_DAYS]: Joi.number()
    .integer()
    .min(1)
    .default(400),
  // Rows per sweep per run. The first run after this ships has every row the
  // system ever wrote to get through, and an unbounded DELETE on that holds a
  // lock for as long as it takes.
  [EnvNames.RETENTION_BATCH_SIZE]: Joi.number()
    .integer()
    .min(1)
    .max(10000)
    .default(500),

  // Retrying a send is the one sweep that touches the outside world, so it is
  // opt-in like the rest: a developer with a real relay configured must not
  // discover it by having yesterday's failed alerts arrive.
  [EnvNames.DELIVERY_RETRY_ENABLED]: Joi.boolean().default(false),
  // How long a row is left alone before it counts as stuck rather than in
  // flight. The first pass is fire-and-forget, so a row written seconds ago
  // may still have a send running against it.
  [EnvNames.DELIVERY_RETRY_DELAY_SECONDS]: Joi.number()
    .integer()
    .min(30)
    .max(86400)
    .default(300),
  [EnvNames.DELIVERY_RETRY_MAX_ATTEMPTS]: Joi.number()
    .integer()
    .min(1)
    .max(10)
    .default(3),

  [EnvNames.OTEL_ENABLED]: Joi.boolean().default(false),
  [EnvNames.OTEL_EXPORTER_OTLP_ENDPOINT]: Joi.string().default(
    'http://localhost:4318',
  ),
  [EnvNames.OTEL_SERVICE_NAME]: Joi.string().default('tu-seguridad-back'),

  [EnvNames.SENTRY_DSN]: Joi.string().optional(),

  // Shared secret gating GET /metrics. Required in production (there is no
  // reverse proxy in front to restrict it); unset in dev leaves the endpoint
  // open, which is what a local scraper expects.
  [EnvNames.METRICS_TOKEN]: Joi.string().when(EnvNames.NODE_ENV, {
    is: 'production',
    then: Joi.string().required(),
    otherwise: Joi.string().optional(),
  }),

  // Live streaming is opt-in and a clean refusal when off, same posture as
  // OTEL_ENABLED and MAIL_ENABLED: no media server on the network means
  // `GET /cameras/:id/live` answers CONFLICT, and nothing else changes.
  // Defaults describe a MediaMTX on the same host with its stock ports, so a
  // developer who flips the switch needs no other variable.
  [EnvNames.MEDIAMTX_ENABLED]: Joi.boolean().default(false),
  // The Control API. Private by definition — it takes recorder credentials and
  // it authenticates nobody, so it must never be bound to a public interface.
  [EnvNames.MEDIAMTX_API_URL]: Joi.string()
    .uri()
    .default('http://127.0.0.1:9997'),
  // The HLS base the browser reaches, which is not the address above: one is
  // reached by this process, the other by the operator's laptop.
  [EnvNames.MEDIAMTX_PUBLIC_URL]: Joi.string()
    .uri()
    .default('http://127.0.0.1:8888'),
  [EnvNames.MEDIAMTX_TIMEOUT_MS]: Joi.number().default(5000),
  // Total playback speed, summed over a space's sessions: N x scale moves
  // about N x 1-1.5 Mbps from the recorder.
  [EnvNames.PLAYBACK_SCALE_BUDGET]: Joi.number().integer().min(1).default(16),

  // Mail is opt-in: unset means credentials are only logged, exactly as before a
  // transport existed. Defaults describe the local mailpit container, so a
  // developer who flips the switch needs no other variable.
  [EnvNames.MAIL_ENABLED]: Joi.boolean().default(false),
  [EnvNames.SMTP_HOST]: Joi.string().default('127.0.0.1'),
  [EnvNames.SMTP_PORT]: Joi.number().port().default(1025),
  // Optional on purpose: mailpit accepts unauthenticated submission, and an empty
  // string must not become a login attempt with a blank password.
  [EnvNames.SMTP_USER]: Joi.string().allow('').optional(),
  [EnvNames.SMTP_PASSWORD]: Joi.string().allow('').optional(),
  [EnvNames.MAIL_FROM]: Joi.string().default(
    'Tu Seguridad <no-reply@tu-seguridad.local>',
  ),
  // ponytail: defaulted rather than required in production, because a production
  // boot with MAIL_ENABLED=false must not be blocked by a mail variable. Promote
  // it to stringRequiredInProduction when mail actually ships, and add it to the
  // schema spec's productionEnv fixture in the same change.
  [EnvNames.APP_BASE_URL]: Joi.string().uri().default('http://localhost:5173'),

  // The in-app help assistant, opt-in like every other outbound integration
  // here: off, `POST /assistant/chat` answers CONFLICT and no gateway is
  // contacted. The URL and the model are the gateway's, and the model is a
  // variable rather than a constant because swapping it is a deployment
  // decision, not a code change.
  [EnvNames.ASSISTANT_ENABLED]: Joi.boolean().default(false),
  [EnvNames.ASSISTANT_API_URL]: Joi.string()
    .uri()
    .default('https://llm.disier.net'),
  // ponytail: defaulted rather than secretRequiredInProduction, for the same
  // reason APP_BASE_URL is — a production boot with ASSISTANT_ENABLED=false must
  // not be blocked by a variable that deployment does not use, and there is no
  // way to say "required only when that switch is on" here without nesting two
  // `when`s. The cost is that a deployment which turns the assistant on and
  // forgets the token boots fine and answers UPSTREAM_ERROR on the first
  // question. Promote it to secretRequiredInProduction (and add it to the spec's
  // productionEnv fixture in the same change) if the assistant ever becomes
  // something a deployment is expected to have.
  [EnvNames.ASSISTANT_API_TOKEN]: Joi.string().default('change-me'),
  [EnvNames.ASSISTANT_MODEL]: Joi.string().default(
    'DisierTECH/DeepSeek-V4-Flash-0731',
  ),
  // Longer than every other timeout here: a language model answering a
  // paragraph is slow in a way a recorder capture and a detection call are not.
  [EnvNames.ASSISTANT_TIMEOUT_MS]: Joi.number().default(30000),

  // The voice half of the assistant: `POST /assistant/transcribe` and
  // `POST /assistant/speak`. A second switch rather than a reuse of
  // ASSISTANT_ENABLED because the chat gateway works today and the audio routes
  // it is supposed to serve do not — chat stays on while voice stays off.
  // ASSISTANT_ENABLED=false still kills both; this one only kills voice.
  [EnvNames.ASSISTANT_VOICE_ENABLED]: Joi.boolean().default(false),
  // Each defaults to the chat gateway's own URL — the escape hatch that makes
  // this buildable while that gateway serves no audio routes: point these two at
  // a local Speaches / kokoro-fastapi container and the routes work end to end
  // without touching ASSISTANT_API_URL. Nothing else about the call changes, so
  // the day the gateway grows the routes both overrides just come back out.
  [EnvNames.ASSISTANT_STT_API_URL]: Joi.string()
    .uri()
    .default(Joi.ref(EnvNames.ASSISTANT_API_URL)),
  [EnvNames.ASSISTANT_TTS_API_URL]: Joi.string()
    .uri()
    .default(Joi.ref(EnvNames.ASSISTANT_API_URL)),
  [EnvNames.ASSISTANT_STT_MODEL]: Joi.string().default('large-v3-turbo'),
  // Forced, not detected: a five-second clip is too short for reliable language
  // identification and every caller of this app speaks Spanish.
  [EnvNames.ASSISTANT_STT_LANGUAGE]: Joi.string().default('es'),
  // Kokoro's Spanish tier is three voices wide and phonemized through espeak-ng
  // rather than Kokoro's own G2P, so the voice is the value most likely to move.
  // Both are placeholders until smoke-tested against the container actually
  // deployed — a Piper voice swaps in here with no code change.
  [EnvNames.ASSISTANT_TTS_MODEL]: Joi.string().default('kokoro'),
  [EnvNames.ASSISTANT_TTS_VOICE]: Joi.string().default('ef_dora'),
  // Roughly two minutes of opus at the bitrate a browser recorder produces, and
  // far more than the five-to-thirty-second clip this route exists for.
  [EnvNames.ASSISTANT_AUDIO_MAX_BYTES]: Joi.number().default(2 * 1024 * 1024),
});

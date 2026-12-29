/**
 * What may be shown of a path, and of a name or an enum value out of a spec. Anything that cannot be shown to be
 * harmless is taken as not.
 */

const SENSITIVE = [
  // An email address, and what a later reporter puts in place of a secret.
  /@|%40|\*\*\*/i,
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  // IPv4, and IPv6 written in full or shortened.
  /(\d{1,3}\.){3}\d{1,3}/,
  /([0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}|[0-9a-f]{0,4}::[0-9a-f]{1,4}|[0-9a-f]{1,4}::/i,
  /eyJ[\w-]{5,}/,
  /\d{6,}/,
  // Card and phone numbers written in groups, a short phone number, and one with a country code.
  /(\d[ .()_\/-]{0,2}){8,}\d/,
  /(?<!\d)\d{3}[-. ]\d{4}(?!\d)/,
  /\+\d[\d ().\/-]{5,}/,
  /(?=[a-f]*\d)[0-9a-f]{16,}/i,
  // Keys that say by their start what they are.
  /(?<![A-Za-z0-9])(glpat-|npm_(?=\w*[A-Z0-9])|gh[pousr]_|github_pat_|xox[abprs]-|sk-|(sk|pk|rk)_(live|test)_|AIza)/,
  /(?<![A-Za-z0-9])(sk|pk|rk)[-_](?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{8}/,
  /\bbearer\s+\S/i,
  /(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{20,}/,
];

/** Random strings change between letters and digits over and over, which words with a number in them do not. */
const isRandom = (text: string): boolean =>
  (text.match(/[A-Za-z0-9_+=-]{12,}/g) ?? []).some((run) => (run.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g)?.length ?? 0) >= 4);

/** Whether a string looks like it could be about a person, or be a secret. */
export const looksSensitive = (text: string): boolean => isRandom(text) || SENSITIVE.some((pattern) => pattern.test(text));

/**
 * Words that paths of web APIs are made of. A path segment made of anything else may be the name of a person or a
 * company, which nothing tells apart from the name of a resource, so words that are also common names are left out.
 */
const WORDS = new Set(
  `about accept access account action activate active activity add address admin agent aggregate alert all allow
  analytics announcement answer api app apply appointment approval approve archive article asset assign assignment
  attachment attendance attribute audit auth authenticate authentication authorize autocomplete availability available
  avatar average backup badge balance banner base basket batch benefit billing binding block blog board body bookmark booking
  brand branch breakdown broadcast browse budget build bulk business cache calculate calendar call callback campaign
  cancel capability card cart case cash catalog category certificate change changelog channel charge chart chat check
  checkout child choice city claim class clear client clone close cloud cluster code collection color column command
  comment commit company compare complete completion component compute conference config configuration confirm connect
  connection console consent contact container content context contract control conversation convert cookie copy core
  count counter country coupon course cover create credential credit criteria cron csrf currency current custom customer
  cycle daily dashboard data database dataset date deactivate deal debit debug decline default define definition
  delete delivery demo department deploy deployment deposit description deselect design destination detail detect
  device diagnostic dialog dictionary diff digest dimension direct directory disable discount discover discussion
  dismiss dispatch display dispute distribution district dns doc document documentation domain done donation download
  draft drive driver duplicate duration echo edit edition editor education element email embed employee empty enable
  end endpoint engine enquiry enroll enrollment enter entitlement entity entry environment error estimate evaluate
  evaluation event example exchange execute execution exist exit expense experiment expire export extension external
  facet factor failure faq favicon favorite feature fee feed feedback fetch file filter finance find finish
  firmware flag flight flow folder follow follower following font food forecast forgot form format forum forward frame
  friend from fulfillment full function fund gallery game gateway general generate geo get gift global goal google
  graph graphql group guest guide handle hardware hash health healthcheck healthz heartbeat hello help hide hierarchy
  highlight history holiday home hook host hotel hour icon id identity ignore image import inbox incident include
  income index industry info information ingest init initialize input insight inspect install instance instruction
  insurance integration intent interaction interest interface internal interview introspect inventory invitation
  invite invoice issue item job join journal json jwt key keyword kind knowledge label language last latest layout
  lead leaderboard league learning leave ledger legal lesson level library license lifecycle like limit line link list
  listing live livez load local locale location lock log login logout logo lookup loyalty machine mail mailbox main
  maintenance manage management manager manifest manual map mapping market marketing match material matrix me measure
  media meeting member membership memory menu merchant merge message metadata meter method metric metrics mfa migrate
  migration milestone mine mobile mode model module monitor month monthly more move movie multi multiple music mute my
  name namespace navigation network new news newsletter next node note notice notification number oauth object
  observation offer office offline oidc onboarding online open openapi operation opt option order org organization origin
  otp out output outlet overview owner package pagination panel parameter parent parse part participant partner
  passkey password past patch path patient pause pay payment payout payroll pdf peer pending people percentage
  performance period permission person personal phase phone photo picture ping pipeline place plan platform play player
  playlist plugin point policy poll pool popular portal portfolio position post postal practice pre preference
  premium preset preview previous pricing primary print priority privacy private probe process product production
  profile program progress project promo promotion prompt property proposal protocol provider provision proxy public
  publish pull purchase push put quality quantity query question queue quick quiz quote rank ranking rate rating read
  reader readiness readyz ready realm reason receipt receive recent recipe recipient recommendation record recover
  recovery recurring redeem redirect reference referral refresh refund region register registration registry reject
  relation relationship release reload remaining reminder remote remove rename renew reorder repeat replace reply report
  repository request require reschedule research reservation reserve reset resolve resource response restart restore
  restriction result resume retry return reveal revenue reverse review revision revoke reward role room root rotate
  route row rpc rss rule run runtime sale sample sandbox save scan scenario schedule schema school scope score screen
  script search season seat secret section secure security segment select self sell send sender sent sequence series
  server service session set setting settlement setup share shared shift shipment shipping shop shopping shortcut show
  sign signature signin signout signup similar simulate single site sitemap size skill skip slot snapshot social socket
  software solution sort source space spec special specification sport sprint sql sso stack staff stage standard star
  start state statement static statistic stats status step stock stop storage store story stream string structure student
  studio style sub subject submission submit subscribe subscriber subscription success suggest suggestion suite summary
  supplier support survey suspend switch symbol sync system table tag target task tax team teacher template tenant term
  terminal terms test testing text theme thread thumbnail ticket tier time timeline timesheet timezone tip title to
  today todo toggle token tool top topic total tour tournament trace track tracker tracking trade traffic training
  transaction transcript transfer transform transition translate translation transport trash travel tree trend trial
  trigger trip trpc type unarchive unassign unblock undo unfollow unit unlike unlink unlock unpublish unread
  unsubscribe up upcoming update upgrade upload url usage use user username utility validate validation value variable
  variant vault vehicle vendor verification verify version video view viewer visibility visit visitor voice volume vote
  voucher wallet warehouse warning watch weather web webhook website week weekly well widget wiki window wishlist
  withdraw withdrawal word work worker workflow workspace write year yearly zip zone
  by for of on in with and or not is as per at no yes`
    .split(/\s+/)
    .filter(Boolean),
);

/** A file name that APIs serve data under. */
const DATA_FILE = /^(.*)\.(json|xml|csv|pdf|txt|ya?ml|rss|atom)$/i;

function isWord(word: string): boolean {
  if (WORDS.has(word)) return true;
  if (word.endsWith('ies') && WORDS.has(`${word.slice(0, -3)}y`)) return true;
  if (/(s|x|ch|sh)es$/.test(word) && WORDS.has(word.slice(0, -2))) return true;
  return word.endsWith('s') && WORDS.has(word.slice(0, -1));
}

/** A segment of a path that names a kind of thing or an action, and no particular one. */
function isApiSegment(segment: string): boolean {
  if (/^v\d{1,2}(\.\d)?$/i.test(segment)) return true;
  const name = DATA_FILE.exec(segment)?.[1] ?? segment;
  if (name.length > 40 || !/^[A-Za-z]+([-_][A-Za-z]+)*$/.test(name)) return false;
  return name
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .split(/[-_]/)
    .every(isWord);
}

export const segmentsOf = (path: string): string[] => path.split('/').filter(Boolean);

/** What follows one of these names someone, even when it reads like a word of an API. */
const OWNERS = /^(users|orgs|accounts|customers|members|people|profiles|tenants|teams)$/i;

/** Whoever is signed in, which is nobody in particular. */
const ONESELF = /^(users|accounts|profiles)\/(me|self|current)$/i;

/** A path of which there is no spec: every segment that is not plainly a word of an API becomes `{id}`. */
export function templatePath(path: string): string {
  return `/${segmentsOf(path)
    .map((segment, i, all) => {
      const before = all[i - 1] ?? '';
      const kept = ONESELF.test(`${before}/${segment}`) || (!OWNERS.test(before) && isApiSegment(segment));
      return kept ? segment : '{id}';
    })
    .join('/')}`;
}

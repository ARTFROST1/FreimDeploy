/**
 * Английская версия контента страницы.
 *
 * Зеркалит коллекции `src/content/**` по форме — те же поля, те же `id`, тот
 * же порядок. Формы сверяет zod (те же схемы, что валидируют русские файлы),
 * состав и порядок — `__tests__/parity.test.ts`.
 *
 * ПОЧЕМУ КОДОМ, А НЕ ВТОРОЙ КОЛЛЕКЦИЕЙ: см. доккоммент `src/i18n/index.ts`.
 *
 * СТРУКТУРНЫЕ ПОЛЯ НЕ ДУБЛИРУЮТСЯ. Иконки (пути SVG) и названия фреймворков —
 * не текст, переводить там нечего, а вторая копия двадцати путей разошлась бы
 * с первой на первой же правке. Они берутся из русских файлов по `id`.
 */
import featuresRu from '../content/home/features.json';
import securityRu from '../content/home/security.json';
import partnersRu from '../content/home/partners.json';
import installRu from '../content/home/install.json';
import type { LocalizedContent } from '../lib/i18n-content';

/** Иконка из русской коллекции по `id` — единственный источник путей SVG. */
function icon(source: { id: string; icon: string }[], id: string): string {
  const found = source.find((item) => item.id === id);
  if (!found) throw new Error(`i18n: нет иконки для «${id}» — id разошлись с русской коллекцией`);
  return found.icon;
}

/** Команда установки одна на все языки: это исполняемая строка, не текст. */
const INSTALL_COMMAND = installRu.find((w) => w.id === 'manual')!.code;

export const EN: LocalizedContent = {
  hero: {
    badge: '',
    title: 'Every client site in one panel. No Docker.',
    subtitle:
      'Connect a GitHub repository — builds, HTTPS, domains and rollbacks take care of themselves. And the client edits the copy without you.',
    ctaPrimary: 'Open the live demo',
    ctaSecondary: 'Copy for AI',
    caption: 'This is the real interface, not a mockup. The demo opens the very same screen.',
  },

  navigation: {
    ctaLabel: 'Open the demo',
    menu: {
      panel: 'Panel',
      cms: 'Client CMS',
      deploy: 'Deploys',
      install: 'Install',
      compare: 'Compare',
    },
  },

  footer: {
    columns: {
      sections: {
        title: 'Product',
        links: {
          panel: 'Panel',
          cms: 'Client CMS',
          deploy: 'Deploys',
          compare: 'Compare',
          demo: 'Live demo',
          docs: 'Docs',
        },
      },
      legal: {
        title: 'Legal',
        links: {
          privacy: 'Privacy Policy',
          terms: 'Terms of Use',
        },
      },
    },
    copyrightSuffix: 'MIT licensed. Updates are signed.',
  },

  sections: {
    features: {
      eyebrow: '',
      title: 'Fourteen things the panel does for you',
      subtitle: '',
    },
    intro: {
      eyebrow: '',
      title: 'One panel, as many clients as you like',
      body: "The panel runs on your server and drives your clients' servers over SSH. Every client keeps their own VDS: their own hosting bill, their own data, their own access. You get one screen with all the sites on it.\n\nWhen a client leaves, you hand over the whole server and remove it from the panel. Nothing has to be migrated or untangled.",
    },
    cta: {
      title: 'See what it looks like from the inside',
      subtitle:
        'The demo opens with no sign-up, no server and not a single real network request.',
    },
    faq: { eyebrow: '', title: 'Frequently asked' },
    stats: {
      eyebrow: '',
      title: 'No Docker: systemd, Caddy and SQLite — nothing else',
    },
    partners: { title: '' },
    cms: {
      title: 'A built-in CMS that feels like WordPress to your client',
      body: 'A separate cabinet comes up next to the panel. The client signs in with an email and a password, clicks the text on the live site and hits “Publish”. They never see the panel, GitHub or the server.',
    },
    deploy: {
      title: 'Every release is checked before a single visitor sees it',
      body: 'The new release is built beside the running one and replaces it whole — but only after it answers a health check. If it does not answer, the previous version keeps serving, and rolling back to any earlier release is one button.',
    },
    demo: {
      title: 'Hit Deploy and watch the log — right now',
      body: 'The demo opens with no sign-up and no server: the panel is filled with made-up projects and everything clicks. Start a deploy, cancel it halfway, roll back to the previous release.',
      note: 'The data is fictional; changes live until you reload the page.',
    },
    install: {
      title: 'One command — or hand the install to your AI agent',
      body: 'You need a VPS running Debian 12+ or Ubuntu 22.04+ with at least 1 GB of RAM, and a domain pointed at its IP. The rest is a setup wizard in the browser.',
    },
    security: {
      title: 'Secrets encrypted, sites isolated, updates signed',
      body: "The platform installs as root on someone else's server, and we treat that accordingly. Protection goes in layers, from the outside in.",
      layers: {
        server: 'Key-only login, brute-force protection',
        panel: 'Two-factor login, optional mTLS',
        secrets: 'Encrypted before they reach the database',
        site: 'Its own unix user, its own directory',
      },
    },
    compare: {
      title: 'How this differs from Vercel and from Coolify',
      body: 'Freim Deploy is a self-hosted alternative to Vercel, Netlify, Render and Heroku: the same workflow, except the server, the domains, the data and the bill are yours.',
      limitsTitle: 'When Freim Deploy is not for you',
    },
  },

  highlights: [
    {
      id: 'commit',
      title: 'An edit is a commit',
      description: 'Every change lands in Git and stays in a history you can read',
    },
    {
      id: 'domain',
      title: 'The cabinet has its own domain',
      description: 'The client opens their own site address and signs in, never seeing the panel',
    },
    {
      id: 'safe',
      title: 'Nothing to break',
      description: 'Access to their own content only: no code, no server, no neighbours',
    },
  ],

  features: [
    {
      id: 'deploy-click',
      title: 'One-click deploy',
      description:
        'Pick a repository and a branch, hit Deploy. Seven stages run on their own, builds are cached.',
    },
    {
      id: 'framework',
      title: 'Framework detection',
      description: 'Next.js, Astro, Nuxt, SvelteKit, Remix, Python and static — with no config',
    },
    {
      id: 'autodeploy',
      title: 'Auto-deploy on git push',
      description: 'A webhook ships the site without you touching anything',
    },
    {
      id: 'logs',
      title: 'Live build logs',
      description: 'Every step is visible, and a build can be cancelled mid-flight',
    },
    {
      id: 'rollback',
      title: 'Instant rollback',
      description: 'One click and you are back on any previous version',
    },
    {
      id: 'domains',
      title: 'Domains and HTTPS',
      description: 'Certificates are issued and renewed for you',
    },
    {
      id: 'secrets',
      title: 'Encrypted secrets',
      description: 'Environment variables and tokens are stored encrypted',
    },
    {
      id: 'isolation',
      title: 'Site isolation',
      description: 'Every site runs under its own system user',
    },
    {
      id: 'servers',
      title: 'Multiple servers',
      description: 'One panel, many machines — clients can be kept apart',
    },
    {
      id: 'cms',
      title: 'A CMS portal for clients',
      description: 'A separate cabinet where the client edits their content without touching code.',
    },
    {
      id: 'postgres',
      title: 'Managed PostgreSQL',
      description: 'A database from the panel; the connection string is filled in for you',
    },
    {
      id: 'services',
      title: 'Several services from one repository',
      description: 'The site and a background worker live separately',
    },
    {
      id: 'monitoring',
      title: 'Monitoring',
      description: 'CPU, memory and disk in real time',
    },
    {
      id: 'backups',
      title: 'Backups',
      description: 'On a schedule, locally or to S3, with a restore check',
    },
  ].map((f) => ({ ...f, icon: icon(featuresRu, f.id) })),

  stats: [
    { id: 'minimum', value: '1', suffix: ' GB', label: 'the absolute minimum, and exactly one site' },
    {
      id: 'ssr',
      value: '300',
      suffix: ' MB',
      label: 'what a server-rendered project takes; static takes almost nothing',
    },
    { id: 'studio', value: '2', suffix: ' GB', label: 'a comfortable start for a studio' },
  ],

  faq: [
    {
      id: 'vs-vercel',
      question: 'How is this different from Vercel, Netlify, Render and Heroku?',
      answer:
        'The workflow is the same: connect a repository, hit Deploy, get a site on HTTPS. What differs is the economics and the control. Sites run on hardware you rent: no build-minute limits, no per-seat billing, no third party holding your production, and no cross-border card payments. You pay for the server.',
    },
    {
      id: 'linux',
      question: 'Do I need to know Linux?',
      answer:
        'To install it, you copy and paste two commands. Everything else is in the web panel. If even that is too much, hand the prompt to an AI agent and it will walk the setup with you.',
    },
    {
      id: 'how-many',
      question: 'How many sites fit on one server?',
      answer:
        'Static sites cost almost nothing — dozens fit comfortably. Server-side rendering takes 150–300 MB per project, so 2 GB holds several such sites plus the panel itself.',
    },
    {
      id: 'private-repos',
      question: 'Does it work with private repositories?',
      answer:
        "Yes. Once the panel is up on its own domain, it offers to install a GitHub App — that's the first thing you see, and it covers every private repo the app is granted. If the App does not fit your setup, a personal access token works as a fallback on the same screen; either way the credential is stored encrypted.",
    },
    {
      id: 'docker',
      question: 'Do I need Docker?',
      answer:
        'No. There is nothing to build, push or pull — sites run directly on the server, which is why 1 GB of memory is enough to start.',
    },
    {
      id: 'failed-deploy',
      question: 'What happens if a deploy fails?',
      answer:
        'Nothing changes for visitors: a release only goes live after a successful health check, and until then the previous version keeps serving. The build log shows exactly which step broke.',
    },
    {
      id: 'migrate',
      question: 'Can I move to another server later?',
      answer: 'Yes — install Freim Deploy on the new server and restore a backup.',
    },
    {
      id: 'client-break',
      question: 'Can a client break something through their cabinet?',
      answer:
        'The client sees the content of their own site and nothing else. No panel, no server, no repository. Every edit they make is an ordinary Git commit that you can see and roll back.',
    },
    {
      id: 'open-source',
      question: 'Is the source code public?',
      answer:
        'Yes. The source code is available under the MIT license. Official updates are signed and verified before installation.',
    },
  ],

  compare: [
    {
      id: 'where',
      label: 'Where the sites run',
      hosted: "on someone else's servers",
      selfHosted: 'on your server',
      freim: 'on your server',
    },
    {
      id: 'docker',
      label: 'Docker',
      hosted: 'not your problem',
      selfHosted: 'required',
      freim: 'not needed',
    },
    {
      id: 'panel',
      label: 'Panel and sites',
      hosted: 'no panel, an account',
      selfHosted: 'panel on the same server it deploys to',
      freim: 'panel drives other servers over SSH',
    },
    {
      id: 'client-portal',
      label: 'Cabinet for the client',
      hosted: 'no',
      selfHosted: 'no',
      freim: 'yes',
    },
    {
      id: 'payment',
      label: 'Payment',
      hosted: 'monthly, foreign card',
      selfHosted: 'the server only',
      freim: 'the server only',
    },
    {
      id: 'language',
      label: 'Interface language',
      hosted: 'English',
      selfHosted: 'English',
      freim: 'Russian',
    },
    {
      id: 'rollback',
      label: 'Rollback',
      hosted: 'yes',
      selfHosted: 'yes',
      freim: 'yes, one button',
    },
    {
      id: 'source',
      label: 'Source code',
      hosted: 'closed',
      selfHosted: 'open',
      freim: 'open under the MIT license',
    },
  ],

  limits: [
    {
      id: 'docker',
      title: 'You need Docker',
      description:
        'Your own images, arbitrary services from Docker Hub, docker-compose — none of that is here, and none of it is planned',
    },
    {
      id: 'cluster',
      title: 'You need a cluster',
      description:
        'Several machines behind one site, load balancing, autoscaling — the platform drives servers one by one',
    },
    {
      id: 'databases',
      title: 'You need a zoo of databases',
      description: 'PostgreSQL is the only managed one',
    },
    {
      id: 'os',
      title: 'Your server is not Debian or Ubuntu',
      description: 'The RHEL family, Alpine, Arch and arm64 are not supported',
    },
  ],

  install: [
    {
      id: 'manual',
      title: 'By hand, in two minutes',
      description:
        'The installer is open — you can read it before running it. The full guide, including DNS and the SSH tunnel, is in the repository.',
      codeLabel: 'on the server, as root',
      code: INSTALL_COMMAND,
    },
    {
      id: 'agent',
      title: 'Or by an AI agent, hands off',
      description:
        'The site is written to be read by agents: there is an agents.md runbook and a ready prompt. The agent checks DNS itself and takes you to a working panel.',
      codeLabel: 'prompt for Claude Code, Cursor, Codex',
      code: 'Install Freim Deploy on my server and take it to a working\npanel. Instructions — artfrost1.github.io/FreimDeploy/agents.md\nMy server: root@<IP> · My domain: <example.com>',
    },
  ],

  security: [
    {
      id: 'unix-user',
      title: 'A separate unix user for every site',
      description:
        "A project cannot read a neighbouring project's files and cannot leave its own directory",
    },
    {
      id: 'encrypted',
      title: 'Secrets are encrypted before they reach the database',
      description: 'The key lives on the server separately and enters the backup as its own part',
    },
    {
      id: 'totp',
      title: 'Two-factor authentication',
      description: 'Signing into the panel is confirmed with a one-time code from an app',
    },
    {
      id: 'mtls',
      title: 'Client certificates (mTLS)',
      description: 'Optional: the panel opens from your machines and from no others',
    },
    {
      id: 'signed',
      title: 'Updates are signed',
      description: 'The signature is verified before install — a tampered release simply will not go in',
    },
    {
      id: 'hardening',
      title: 'The installer hardens the server',
      description: 'It disables SSH password login and sets up brute-force protection during install',
    },
  ].map((s) => ({ ...s, icon: icon(securityRu, s.id) })),

  /** Названия фреймворков — имена собственные, кроме «статики». */
  partners: partnersRu.map((p) => (p.id === 'статика' ? { ...p, name: 'static' } : p)),
};

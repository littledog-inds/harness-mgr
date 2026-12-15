/**
 * Static pinned manifest of lean replacement skills shipped with hm.
 * Keeping pinned download metadata as a static module (rather than fs.readFileSync)
 * prevents file-read taint from reaching outbound raw.githubusercontent.com requests.
 */
export const LEAN_SKILLS_CATALOG = Object.freeze({
  'skill-vercel-labs': {
    name: 'web-design-guidelines',
    skillRepo: 'vercel-labs/agent-skills',
    revision: '18e8440f8e9eebe072fe1617bf19af957e942a97',
    directory: 'skills/web-design-guidelines',
    lines: 51,
    bytes: 2077,
    files: [
      {
        path: 'SKILL.md',
        sha256: '360b1240acfffa95e76373db9f837a1f28aba8f6d4c361e3d588be0eaefaa070',
      },
      {
        path: 'references/command.md',
        sha256: 'd246b026f4f29b5823a9cc857f9edf3d2507002e055e32040cadeaf3b38e0234',
      },
    ],
  },
  'skill-find-skills': {
    name: 'find-skills',
    skillRepo: 'vercel-labs/skills',
    revision: 'd6a9216cb6f70efaec9906aa923dd4a3d4b1f5a3',
    directory: 'skills/find-skills',
    lines: 141,
    bytes: 5472,
    files: [
      {
        path: 'SKILL.md',
        sha256: 'c00eeea0e13e74fe4a9d84ba0a8542205a1b736d65f13134fe1a6647eb14976f',
      },
    ],
  },
  'skill-mattpocock': {
    name: 'tdd',
    skillRepo: 'mattpocock/skills',
    revision: '8497ce434abe59d36dc159ef47d46b4f84912c4f',
    directory: 'skills/engineering/tdd',
    lines: 39,
    bytes: 3926,
    files: [
      {
        path: 'SKILL.md',
        sha256: 'b180fc844c93498d5b159496f6b6a8c70c91fcf758119b3a1d3137d67c3c55de',
      },
      {
        path: 'agents/openai.yaml',
        sha256: 'ea6f01cf1b8c06a4b0f5b649d74b1b8ce8685e72af1b38d70d877693e092af0b',
      },
      {
        path: 'mocking.md',
        sha256: '3ceb807fdf4a47d6a93d4d9a891e5ba6d362a6247bd08adc451feebfc17361ef',
      },
      {
        path: 'tests.md',
        sha256: '859f9e592c188fda4fc7277dd180e4ce9c7a2e13f6efe1f6f29eccc9d28c106a',
      },
    ],
  },
  'skill-elements-of-style': {
    name: 'writing-clearly-and-concisely',
    skillRepo: 'obra/the-elements-of-style',
    revision: '05fc4f0d2b97b7c042dd9949ad658568e4a1324e',
    directory: 'skills/writing-clearly-and-concisely',
    lines: 62,
    bytes: 2211,
    files: [
      {
        path: 'SKILL.md',
        sha256: '1448ea19147b339ce37ae70551b233bb329d6bdfa46f0bf627b43b6133372233',
      },
      {
        path: 'elements-of-style.md',
        sha256: 'd0edf854b5d39e22da68793603830e5bbdddb9266d272007993bcb821ba2799d',
      },
    ],
  },
  'skill-playwright-qa': {
    name: 'playwright-skill',
    skillRepo: 'lackeyjb/playwright-skill',
    revision: 'dd47a6a023e249eb1b36e9e943eab89d0900865d',
    directory: 'skills/playwright-skill',
    lines: 215,
    bytes: 7741,
    files: [
      {
        path: 'API_REFERENCE.md',
        sha256: '948e778e15e24d453219be6e05889416f088b59469818875f728d97a4ad17603',
      },
      {
        path: 'SKILL.md',
        sha256: '6dc254f552392e1f5b8704434e982cd26375d04ebe815084d1b47af1ee2a971f',
      },
      {
        path: 'lib/helpers.js',
        sha256: 'b837864b43126da1c0fc216b4d555b14a52c78bd78e0075af0c6acd1efa0e010',
      },
      {
        path: 'package-lock.json',
        sha256: 'a0502f20d5c475c9654b8a6faa69263d2eb7ab0c7898c3c0a2490ddc75316df3',
      },
      {
        path: 'package.json',
        sha256: '8f1870c8f1124cadae0bf493eccdbc8e2df48124f90d2eecaef0c43638906d8e',
      },
      {
        path: 'run.js',
        sha256: 'f2afe1a17379548abee60e91c9cee9a3907ff5ae9a2423d9190e45ace761399d',
        executable: true,
      },
    ],
  },
  'skill-semgrep': {
    name: 'semgrep',
    skillRepo: 'semgrep/skills',
    revision: '68177b8830f96cd9d10dacbb14dde2566360503d',
    directory: 'skills/semgrep',
    lines: 321,
    bytes: 9378,
    files: [
      {
        path: 'README.md',
        sha256: '84c1a4430da3d20fd4fbef1878346660f344f2cec756727eee637fdd9d16c7fa',
      },
      {
        path: 'SKILL.md',
        sha256: '02c9f5fc139144f8d5c911629f7072985653f3e75407f14962e7e9d8e3104e9a',
      },
      {
        path: 'references/quick-reference.md',
        sha256: 'a1fa043d70ea64a883d7e129f172b55eb1c82be220d513ef5337c1d8c6acc817',
      },
      {
        path: 'references/workflow.md',
        sha256: '40e64bf8daceab3c072d7fdc977e89208b22437697a39e21c27ff6ab1bd57bfb',
      },
    ],
  },
  'skill-neon-postgres': {
    name: 'neon-postgres',
    skillRepo: 'neondatabase/agent-skills',
    revision: '974866428f5ac6b479f35e6e8f876a067ae991b9',
    directory: 'plugins/antigravity/skills/neon-postgres',
    lines: 338,
    bytes: 22399,
    files: [
      {
        path: 'SKILL.md',
        sha256: '3a89cf969d68ed5cc796827cbb6c3180ee15f2b62c44f41228241e8eaa8362bc',
      },
      {
        path: 'references/branching.md',
        sha256: '2212db6f23cfe5ac666ace66f1e434a40234bfcb1c046e9ab883d6206643ab1a',
      },
      {
        path: 'references/egress-optimization.md',
        sha256: 'c103951687a0f9d6ca2c3ee74b3fa68a0925c2269fb0aa13156f087d44a78e18',
      },
      {
        path: 'references/full-text-search.md',
        sha256: 'ddeb529f7a6c520b4a94007f6196c47ed8f632b764b8be31e37a7b51324c8186',
      },
      {
        path: 'references/hybrid-search.md',
        sha256: '047b80f8d23df81565bb030a9c3b0a79dd7eea86da1b7b64c2e861e20dfd78d5',
      },
      {
        path: 'references/lakebase-search-drizzle.md',
        sha256: '1e9c764004a40010186b89647d92fb1ee79eeaba64a674cf01e75415413e8067',
      },
      {
        path: 'references/vector-search.md',
        sha256: '062a6d1d7aa8185731d2ce5aa9efa201dfae64221a3383e42b66e4f5a438a84f',
      },
    ],
  },
  'skill-hashicorp-terraform': {
    name: 'terraform-style-guide',
    skillRepo: 'hashicorp/agent-skills',
    revision: '5e30fa5c867ba6777c37e4206babfd08049c396f',
    directory: 'plugins/terraform/skills/terraform-style-guide',
    lines: 316,
    bytes: 6963,
    files: [
      {
        path: 'SECURITY.md',
        sha256: '3dc8ffa10139e9772c5c102fee6377f66f5167bd043a7c43e6e5df682dc75f92',
      },
      {
        path: 'SKILL.md',
        sha256: '3a5c2e06a1daa07600d03f48328d1479284e7a9d59d66b2663693ca972080e22',
      },
    ],
  },
});

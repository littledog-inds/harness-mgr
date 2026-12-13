import { asciiVerbatim, c, getTheme, padRight, renderThemeSwatches } from '../ansi.js';
import { getThemesDir, getCustomThemeWarnings } from '../themes.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { cleanSingleLine } from './shared.js';

export function printConfigThemeList(all, flags) {
  const themesDir = getThemesDir();
  const warnings = getCustomThemeWarnings();
  const activeId = getTheme().id;
  if (flags.has('--json')) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          activeTheme: activeId,
          themesDir,
          themes: all.map((t) => ({
            id: t.id,
            name: t.name,
            mode: t.mode,
            description: t.description,
            custom: Boolean(t.custom),
            ...(t.filePath ? { filePath: t.filePath } : {}),
          })),
          warnings,
        },
        null,
        2
      )
    );
    return;
  }
  const customCount = all.filter((t) => t.custom).length;
  const builtInCount = all.length - customCount;
  const countSummary =
    customCount > 0 ? `${all.length}: ${builtInCount} built-in, ${customCount} custom` : `${all.length}`;
  console.log(`\n${c.bold(c.cyan(`Available TUI Themes (${countSummary})`))}\n`);
  for (const t of all) {
    const mark = t.id === activeId ? c.green('●') : ' ';
    const customTag = t.custom ? ` ${c.yellow('[custom]')}` : '';
    console.log(
      `  ${mark} ${renderThemeSwatches(t)}  ${padRight(c.cyan(t.id), 22)} ${padRight(t.name, 22)} ${padRight(c.gray(t.mode), 6)} ${c.gray(t.description)}${customTag}`
    );
  }
  console.log(`\n  Custom themes dir: ${c.gray(asciiVerbatim(cleanSingleLine(themesDir)))}`);
  if (warnings.length > 0) {
    console.log(`\n  ${c.bold(c.yellow(`Custom theme warning(s) (${warnings.length}):`))}`);
    for (const w of warnings) {
      console.log(`    ${c.yellow('!')} ${c.gray(cleanSingleLine(w.file))}: ${cleanSingleLine(w.message)}`);
    }
  }
  console.log(`\n  Apply via ${c.bold('hm config theme <id>')} or press ${c.bold('[t]')} inside ${c.bold('hm')} for live preview.\n`);
}

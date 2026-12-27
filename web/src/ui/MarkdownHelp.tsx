import { renderMarkdown } from '../lib/markdown.ts';
import { t } from '../i18n/index.ts';

const rows = (): string[] => [
  t('ui.markdownHelp.exampleBold'),
  t('ui.markdownHelp.exampleItalic'),
  t('ui.markdownHelp.exampleLink'),
  t('ui.markdownHelp.exampleHeading1'),
  t('ui.markdownHelp.exampleHeading2'),
  t('ui.markdownHelp.exampleList'),
  t('ui.markdownHelp.exampleCode'),
  t('ui.markdownHelp.exampleCodeBlock'),
  t('ui.markdownHelp.exampleQuote'),
];

export function MarkdownHelp() {
  return (
    <div className="md-help">
      <h3 className="md-help-title">{t('ui.markdownHelp.formatText')}</h3>
      <table className="md-help-table" aria-label={t('ui.markdownHelp.markdownHelp')}>
        <thead>
          <tr><th scope="col">{t('ui.markdownHelp.formatting')}</th><th scope="col">{t('ui.markdownHelp.result')}</th></tr>
        </thead>
        <tbody>
          {rows().map((src) => (
            <tr key={src}>
              <td><code>{src}</code></td>
              <td className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(src) }} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

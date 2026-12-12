import { fileURLToPath } from 'node:url'
import { compilePluxelParaglide } from '@pluxel/rolldown/internal/i18n'

await compilePluxelParaglide(fileURLToPath(new URL('..', import.meta.url)))

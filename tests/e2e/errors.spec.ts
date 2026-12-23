import { expect } from '@playwright/test'
import { collectReports, mockApp, test, type MockOptions } from './fixtures'

const CANNOT_RENDER = "Cette visualisation ne peut pas s'afficher. "
const DATASET_NOT_FOUND = 'Le jeu de données de cette visualisation est introuvable.'
const LINKED = ['gtfs-shapes', 'gtfs-stops']

const situations: { name: string, options: MockOptions, failing?: string[], status?: number, headline?: string, text: string, reported?: boolean }[] = [
  { name: 'aucun jeu sélectionné', options: { datasets: [] }, headline: 'Configuration incomplète. ', text: 'Sélectionnez un jeu de données GTFS.' },
  {
    name: 'aucun jeu lié « tracés » ni « arrêts »',
    options: { withoutRelated: true, withoutRealtime: true },
    headline: 'Configuration incomplète. ',
    text: "Aucun jeu lié « tracés » ou « arrêts » n'a été trouvé : sélectionnez un jeu de données produit par le traitement GTFS."
  },
  { name: 'jeu de métadonnées supprimé', options: {}, failing: ['gtfs-meta'], text: DATASET_NOT_FOUND },
  { name: 'toutes les couches supprimées', options: {}, failing: LINKED.map(id => `${id}/lines*`), text: DATASET_NOT_FOUND },
  {
    name: 'jeu de métadonnées indisponible, sans le signaler',
    options: {},
    failing: ['gtfs-meta'],
    status: 403,
    text: "Les jeux de données liés n'ont pas pu être chargés. Le jeu sélectionné est peut-être en cours de traitement, réessayez dans quelques minutes.",
    reported: false
  }
]

test.describe('ce qui empêche la carte de s\'afficher', () => {
  for (const { name, options, failing = [], status = 404, headline = CANNOT_RENDER, text, reported = true } of situations) {
    test(name, async ({ page }) => {
      const reports = collectReports(page)
      await mockApp(page, options)
      for (const path of failing) await page.route(`**/api/v1/datasets/${path}`, route => route.fulfill({ status, body: 'refused' }))
      await page.goto('/')

      await expect(page.locator('.v-empty-state__text')).toHaveText(text, { timeout: 15000 })
      await expect.poll(() => page.evaluate(() => (window as any).__captureCalled)).toBe(true)
      await expect.poll(() => reports).toEqual(reported ? [headline + text] : [])
      await expect(page.locator('.v-snackbar')).toHaveCount(0)
    })
  }

  test('une seule couche supprimée : la carte reste, avec une notification', async ({ page }) => {
    const reports = collectReports(page)
    await mockApp(page, { withoutRealtime: true })
    await page.route('**/api/v1/datasets/gtfs-stops/lines*', route => route.fulfill({ status: 404, body: 'not found' }))
    await page.goto('/')

    await expect(page.locator('.navigation-side .route-item')).toHaveCount(2, { timeout: 15000 })
    await expect(page.getByText('Échec du chargement de la couche « Réseau Test - arrêts »')).toBeVisible()
    expect(reports).toEqual([])
  })
})

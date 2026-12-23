<script setup lang="ts">
import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import type { FeatureCollection } from 'geojson'
import { useI18n } from 'vue-i18n'
import DfApplicationError from '@data-fair/lib-vuetify/application-error.vue'
import DfUiNotif from '@data-fair/lib-vuetify/ui-notif.vue'
import { useUiNotif } from '@data-fair/lib-vue/ui-notif.js'
import { useConfig } from './composables/config'
import reactiveSearchParams from '@data-fair/lib-vue/reactive-search-params-global.js'
import { useFamily } from './composables/use-family'
import {
  applyFallbackColor,
  buildRouteIndex,
  filterFeaturesByRoutes,
  filterPlatformStops,
  filterStopsByRouteNames,
  loadGeoJson,
  resolveAllowedRouteIds,
  type LinkedRef
} from './composables/gtfs'
import type { Selection } from './composables/selection'
import { filterVehiclesByRoutes, useVehicles } from './composables/use-vehicles'
import MapWrapper from './components/map-wrapper.vue'
import styleOverrides from './assets/styles.json'

const { t } = useI18n()
const { config, error } = useConfig()
const { sendUiNotif } = useUiNotif()
const family = useFamily()

/* ------------------------------------------------------------------ */
/* Fond de carte                                                       */
/* ------------------------------------------------------------------ */

const DEFAULT_STYLE = 'klokantech-basic'

const styleUrl = computed(() => {
  const style = (config.value as any)?.map?.style ?? DEFAULT_STYLE
  return (styleOverrides as any)[style] ?? `${window.location.origin}/tileserver/styles/${style}/style.json`
})

/* ------------------------------------------------------------------ */
/* Chargement des couches statiques                                    */
/* ------------------------------------------------------------------ */

type LayerStatus = 'idle' | 'loading' | 'done' | 'error' | 'notFound'

const rawShapes = shallowRef<FeatureCollection | null>(null)
const rawStops = shallowRef<FeatureCollection | null>(null)
const shapesStatus = ref<LayerStatus>('idle')
const stopsStatus = ref<LayerStatus>('idle')

const fallbackColor = computed(() => (config.value as any)?.map?.fallbackColor ?? '#1976D2')

/* ------------------------------------------------------------------ */
/* Filtre de lignes (configuration.routes)                             */
/* ------------------------------------------------------------------ */

// toutes les lignes présentes dans les tracés bruts, pour résoudre le mode exclusion
const allRouteIds = computed(() => (rawShapes.value?.features ?? [])
  .map(f => (f.properties as Record<string, unknown> | null)?.route_id)
  .filter(id => (typeof id === 'string' || typeof id === 'number') && id !== '')
  .map(String))

const allowedRouteIds = computed(() => resolveAllowedRouteIds(
  (config.value as any)?.routes?.mode,
  (config.value as any)?.routes?.ids,
  allRouteIds.value
))

const shapes = computed(() => rawShapes.value
  ? filterFeaturesByRoutes(applyFallbackColor(rawShapes.value, fallbackColor.value), 'route_id', allowedRouteIds.value)
  : null)
const routeIndex = computed(() => buildRouteIndex(shapes.value, fallbackColor.value))

// noms affichés des lignes autorisées (les arrêts et les passages portent ce nom, pas route_id)
const allowedRouteNames = computed<Set<string> | null>(() =>
  allowedRouteIds.value ? new Set([...routeIndex.value.values()].map(r => r.shortName)) : null)

const stops = computed(() => filterStopsByRouteNames(filterPlatformStops(rawStops.value), allowedRouteNames.value))

/** Les deux chargements de couches sont terminés (succès ou échec). */
const layersSettled = computed(() =>
  [shapesStatus.value, stopsStatus.value].every(status => status !== 'idle' && status !== 'loading') &&
  // tant que la famille n'est pas résolue, un `href` encore absent n'est pas un état final
  (family.resolved.value || !!family.error.value ||
    !!family.shapesDataset.value?.href || !!family.stopsDataset.value?.href))

async function loadLayer (dataset: LinkedRef | null | undefined, target: typeof rawShapes, status: Ref<LayerStatus>) {
  if (!dataset?.href) {
    target.value = null
    status.value = 'done'
    return
  }
  status.value = 'loading'
  try {
    const { collection, truncated } = await loadGeoJson(dataset.href)
    target.value = collection
    if (truncated) {
      sendUiNotif({
        type: 'warning',
        msg: `La couche « ${dataset.title} » est incomplète : seuls les ${collection.features.length} premiers objets sont affichés.`
      })
    }
    status.value = 'done'
  } catch (err: any) {
    if (err?.status === 404) {
      status.value = 'notFound'
      return
    }
    status.value = 'error'
    notifLayerError(dataset, err)
  }
}

function notifLayerError (dataset: LinkedRef, error?: any) {
  sendUiNotif({ type: 'error', msg: `Échec du chargement de la couche « ${dataset.title} »`, error })
}

// every configured layer was deleted: nothing to draw; a single one is only notified
const layersNotFound = computed(() => {
  const statuses = [family.shapesDataset.value && shapesStatus.value, family.stopsDataset.value && stopsStatus.value].filter(Boolean)
  return layersSettled.value && !!statuses.length && statuses.every(status => status === 'notFound')
})
watch(layersSettled, (settled) => {
  if (!settled || layersNotFound.value) return
  if (shapesStatus.value === 'notFound') notifLayerError(family.shapesDataset.value!)
  if (stopsStatus.value === 'notFound') notifLayerError(family.stopsDataset.value!)
})

// surveille le href (et non l'objet) : l'echo set-config du draft renvoie un nouvel objet
// à chaque sauvegarde, ce qui relancerait inutilement le téléchargement des couches
watch(() => family.shapesDataset.value?.href, () => loadLayer(family.shapesDataset.value, rawShapes, shapesStatus), { immediate: true })
watch(() => family.stopsDataset.value?.href, () => loadLayer(family.stopsDataset.value, rawStops, stopsStatus), { immediate: true })

/* ------------------------------------------------------------------ */
/* Véhicules temps réel                                                */
/* ------------------------------------------------------------------ */

const realtimeEnabled = computed(() => (config.value as any)?.realtime?.enabled !== false)
const refreshInterval = computed(() => Number((config.value as any)?.realtime?.refreshInterval ?? 15))
const realtimeUrl = computed<string | undefined>(() => family.realtimeUrl.value ?? undefined)

const {
  vehicles,
  lastUpdated,
  status: realtimeStatus,
  error: vehiclesError
} = useVehicles({
  url: realtimeUrl,
  enabled: realtimeEnabled,
  intervalSeconds: refreshInterval,
  routeIndex,
  fallbackColor
})

// les véhicules des lignes masquées par la configuration ne sont ni affichés ni comptés
const displayVehicles = computed(() => filterVehiclesByRoutes(vehicles.value, allowedRouteIds.value))

// Un flux récupéré mais sans positions (vide ou TripUpdate) est un cas fréquent de
// confusion : on l'explicite dans la légende au lieu d'afficher « 0 véhicule ».
const realtimeMessage = computed(() => {
  if (!realtimeUrl.value || !realtimeEnabled.value) return null
  if (realtimeStatus.value === 'trip-update') {
    return 'Ce flux GTFS-RT est au format TripUpdate : il ne contient pas de positions de véhicules.'
  }
  if (realtimeStatus.value === 'empty') {
    return 'Le flux GTFS-RT ne contient aucun véhicule pour le moment.'
  }
  return null
})

watch(realtimeStatus, (value, previous) => {
  if (value === 'trip-update' && previous !== 'trip-update') {
    sendUiNotif({ type: 'warning', msg: realtimeMessage.value ?? '' })
  }
})

watch(vehiclesError, (message) => {
  if (message) sendUiNotif({ type: 'error', msg: 'Échec de la récupération des véhicules en temps réel', errorMsg: message })
})

/* ------------------------------------------------------------------ */
/* Sélection d'une ligne et détail dans le panneau                     */
/* ------------------------------------------------------------------ */

const highlightRouteId = ref<string | null>(reactiveSearchParams.route || null)
// la ligne restaurée depuis l'URL ouvre directement son détail dans le panneau
const selection = ref<Selection | null>(highlightRouteId.value ? { kind: 'route', routeId: highlightRouteId.value } : null)

// ligne sélectionnée persistée dans l'URL : partage de lien et restauration au rafraîchissement
watch(highlightRouteId, (value) => {
  if (value) reactiveSearchParams.route = value
  else delete reactiveSearchParams.route
})

// route changed from outside (parent page through d-frame sync-params, history): follow it
watch(() => reactiveSearchParams.route, (value) => {
  const routeId = value || null
  if (routeId === highlightRouteId.value) return
  selectRoute(routeId)
})

// lien périmé (la route n'existe plus dans le réseau) : ne pas filtrer la carte sur du vide
watch([routeIndex, highlightRouteId], ([index, id]) => {
  if (id && index.size && !index.has(id)) {
    highlightRouteId.value = null
    if (selection.value?.kind === 'route' && selection.value.routeId === id) selection.value = null
  }
})

watch(() => family.metadataDataset.value?.id, () => {
  highlightRouteId.value = null
  selection.value = null
})

// clic sur la carte : détail seulement, sans filtre des lignes
function select (value: Selection) {
  highlightRouteId.value = null
  selection.value = value
}

// clic sur la carte vide : désélection complète (détail + filtre de légende)
function clear () {
  highlightRouteId.value = null
  selection.value = null
}

// clic dans la légende : filtre la carte sur la ligne et ouvre son détail
function selectRoute (routeId: string | null) {
  highlightRouteId.value = routeId
  selection.value = routeId ? { kind: 'route', routeId } : null
}

// le compteur de la légende reflète le filtre de ligne actif
const vehicleCount = computed(() => {
  if (!highlightRouteId.value) return displayVehicles.value.features.length
  return displayVehicles.value.features.filter(f => f.properties.routeId === highlightRouteId.value).length
})

const mapReady = ref(false)

/** What keeps the map from being displayed, props of the shared error component. */
const applicationError = computed(() => {
  if (error.value) return { kind: 'incompleteConfig', detail: t(error.value) } as const
  const hasLayers = !!family.shapesDataset.value || !!family.stopsDataset.value
  // l'erreur de résolution n'est affichée que si la configuration n'a pas déjà des couches
  if (layersNotFound.value || (family.error.value === 'metadataNotFound' && !hasLayers)) return { kind: 'datasetNotFound' } as const
  // rights of the visitor or temporary failure: shown, never reported
  if (family.error.value && !hasLayers) return { message: t('metadataUnavailable'), report: false }
  if (family.resolved.value && !hasLayers) return { kind: 'incompleteConfig', detail: t('noLayers'), report: !family.partial.value } as const
  return null
})

const title = computed(() => {
  const t = family.metadataDataset.value?.title ?? ''
  return t.replace(/\s*-\s*métadonnées\s*$/i, '') || 'Réseau de transport'
})

/* ------------------------------------------------------------------ */
/* Capture (miniature et captures data-fair)                           */
/* ------------------------------------------------------------------ */

let captureCalled = false
watch([mapReady, lastUpdated, layersSettled, applicationError], () => {
  if (captureCalled) return
  // configuration inexploitable : capturer quand même pour ne pas attendre le timeout du service
  if (applicationError.value) {
    captureCalled = true
    window.triggerCapture?.(false)
    return
  }
  const hasRealtime = !!realtimeUrl.value && realtimeEnabled.value
  const realtimeSettled = !hasRealtime || lastUpdated.value != null || vehiclesError.value != null
  if (mapReady.value && layersSettled.value && realtimeSettled) {
    captureCalled = true
    // laisse passer le fitBounds déclenché par l'arrivée des tracés
    requestAnimationFrame(() => window.triggerCapture?.(false))
  }
}, { immediate: true })
</script>

<template>
  <v-app>
    <v-main>
      <div
        v-if="applicationError"
        class="empty-wrap"
      >
        <DfApplicationError v-bind="applicationError" />
      </div>
      <MapWrapper
        v-else
        :shapes="shapes"
        :stops="stops"
        :vehicles="displayVehicles"
        :route-index="routeIndex"
        :style-url="styleUrl"
        :line-width="(config as any)?.map?.lineWidth ?? 4"
        :stop-radius="(config as any)?.map?.stopRadius ?? 5"
        :vehicle-size="(config as any)?.map?.vehicleSize ?? 8"
        :fit-key="family.metadataDataset.value?.id ?? null"
        :highlight-route-id="highlightRouteId"
        :title="title"
        :routes="[...routeIndex.values()]"
        :has-vehicles="!!realtimeUrl && realtimeEnabled"
        :last-updated="lastUpdated"
        :realtime-message="realtimeMessage"
        :vehicle-count="vehicleCount"
        :selection="selection"
        :stop-times-href="family.stopTimesDataset.value?.href ?? null"
        :allowed-route-names="allowedRouteNames"
        :panel-position="(config as any)?.panelPosition === 'left' ? 'left' : 'right'"
        :large-panel="(config as any)?.largePanel === true"
        @ready="mapReady = true"
        @select="select"
        @clear="clear"
        @select-route="selectRoute"
      />
    </v-main>
    <DfUiNotif v-if="!applicationError" />
  </v-app>
</template>

<i18n lang="yaml">
fr:
  noConfig: Cette application n'est pas encore configurée.
  noDataset: Sélectionnez un jeu de données GTFS.
  noLayers: "Aucun jeu lié « tracés » ou « arrêts » n'a été trouvé : sélectionnez un jeu de données produit par le traitement GTFS."
  metadataUnavailable: Les jeux de données liés n'ont pas pu être chargés. Le jeu sélectionné est peut-être en cours de traitement, réessayez dans quelques minutes.
en:
  noConfig: This application has not been configured yet.
  noDataset: Select a GTFS dataset.
  noLayers: "No linked shapes or stops dataset was found: select a dataset produced by the GTFS processing."
  metadataUnavailable: The linked datasets could not be loaded. The selected dataset may still be processing, try again in a few minutes.
</i18n>

<style scoped>
.empty-wrap {
  height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
}
</style>

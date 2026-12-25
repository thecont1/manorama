/** Test-only entry exposing the manifest for byte comparisons after navigation. */
import { render } from 'hono/jsx/dom'
import GalleryShell from '../app/components/GalleryShell'
import Viewer from '../app/islands/Viewer'
import { BundledSource, mediaCountOf } from '../app/lib/imagesource'
import type { GalleryManifest } from '../app/lib/imagesource'

import { fetchGallery } from './lib/api'
import './styles.css'

declare global {
  interface Window {
    __MANORAMA_AD_FIXTURE_STATE__?: {
      manifest: GalleryManifest
      imagesJsonAtOpen: string
    }
  }
}

const root = document.getElementById('app')
if (!root) throw new Error('Fixture root is missing')

const gallery = await fetchGallery(window.location.origin, 'fixture', 'ads-fixture')
const manifest = gallery.manifest
const source = new BundledSource(manifest)

window.__MANORAMA_AD_FIXTURE_STATE__ = {
  manifest,
  imagesJsonAtOpen: JSON.stringify(manifest.images),
}

render(
  <GalleryShell settings={gallery.settings} mediaCount={mediaCountOf(source.list())}>
    <Viewer slug={manifest.slug} images={source.list()} settings={gallery.settings} />
  </GalleryShell>,
  root,
)

import * as THREE from 'three'
import { Particle } from '../physics/Particle'
import { FluidRenderer } from '../rendering/FluidRenderer'

export class ParticleInspector {
    private _hSphere: THREE.LineSegments
    private _selectedMarker: THREE.Mesh
    private _selected: Particle | null = null
    private _h: number
    private _renderer: FluidRenderer
    private _raycaster = new THREE.Raycaster()
    private _mouse = new THREE.Vector2()
    private _pendingClick = false
    private _panel: HTMLDivElement

    private static readonly COL_NORMAL = new THREE.Color(0x2288ff)
    private static readonly COL_SELECTED = new THREE.Color(0xffffff)
    private static readonly COL_NEIGHBOR = new THREE.Color(0xff6622)

    constructor(
        scene: THREE.Scene,
        canvas: HTMLCanvasElement,
        camera: THREE.PerspectiveCamera,
        renderer: FluidRenderer,
        h: number
    ) {
        this._h = h
        this._renderer = renderer

        // ── Sphère wireframe rayon h ──────────────────────────
        const sphereGeo = new THREE.SphereGeometry(h, 24, 16)
        const edgesGeo = new THREE.EdgesGeometry(sphereGeo)
        sphereGeo.dispose()
        const wireMat = new THREE.LineBasicMaterial({
            color: 0xffaa00,
            transparent: true,
            opacity: 0.6,
            depthWrite: false,
        })
        this._hSphere = new THREE.LineSegments(edgesGeo, wireMat)
        this._hSphere.visible = false
        scene.add(this._hSphere)

        // ── Marqueur particule sélectionnée ───────────────────
        const markerGeo = new THREE.SphereGeometry(0.07, 16, 12)
        const markerMat = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            depthTest: false,
        })
        this._selectedMarker = new THREE.Mesh(markerGeo, markerMat)
        this._selectedMarker.visible = false
        scene.add(this._selectedMarker)

        // ── Panel UI ──────────────────────────────────────────
        this._panel = this._createPanel()
        document.body.appendChild(this._panel)

        // ── Clic ──────────────────────────────────────────────
        canvas.addEventListener('click', (e) => {
            const rect = canvas.getBoundingClientRect()
            this._mouse.set(
                ((e.clientX - rect.left) / rect.width) * 2 - 1,
                -((e.clientY - rect.top) / rect.height) * 2 + 1
            )
            this._raycaster.setFromCamera(this._mouse, camera)
            this._pendingClick = true
        })
    }

    // ─── Appelé chaque frame depuis main.ts ──────────────────
    update(particles: Particle[], camera: THREE.PerspectiveCamera): void {
        if (this._pendingClick) {
            this._pendingClick = false
            this._selectNearest(particles)
        }

        if (!this._selected) return

        // Suit la particule en temps réel
        const pos = this._selected.position
        this._hSphere.position.set(pos.x, pos.y, pos.z)
        this._selectedMarker.position.set(pos.x, pos.y, pos.z)

        this._refreshColors(particles)
        this._updatePanel(particles)
    }

    // ─── Raycasting : particule la plus proche du rayon ──────
    private _selectNearest(particles: Particle[]): void {
        const ray = this._raycaster.ray
        const tmp = new THREE.Vector3()
        let bestDist = Infinity
        let best: Particle | null = null

        for (const p of particles) {
            tmp.set(p.position.x, p.position.y, p.position.z)
            const d = ray.distanceToPoint(tmp)
            if (d < bestDist) {
                bestDist = d
                best = p
            }
        }

        if (best && bestDist < 0.15) {
            this._selected = best
            this._hSphere.visible = true
            this._selectedMarker.visible = true
            this._renderer.skipColorUpdate = true
            this._panel.style.display = 'flex'
        } else {
            this._deselect(particles)
        }
    }

    // ─── Déselection ─────────────────────────────────────────
    private _deselect(particles: Particle[]): void {
        this._selected = null
        this._hSphere.visible = false
        this._selectedMarker.visible = false
        this._renderer.skipColorUpdate = false
        this._panel.style.display = 'none'

        // Remet les couleurs normales
        const col = ParticleInspector.COL_NORMAL
        for (let i = 0; i < particles.length; i++) {
            this._renderer.mesh.setColorAt(i, col)
        }
        if (this._renderer.mesh.instanceColor) {
            this._renderer.mesh.instanceColor.needsUpdate = true
        }
    }

    // ─── Couleurs voisines ────────────────────────────────────
    private _refreshColors(particles: Particle[]): void {
        if (!this._selected) return

        const h2 = this._h * this._h
        const sp = this._selected.position

        for (let i = 0; i < particles.length; i++) {
            const p = particles[i]
            const dx = p.position.x - sp.x
            const dy = p.position.y - sp.y
            const dz = p.position.z - sp.z
            const r2 = dx * dx + dy * dy + dz * dz

            if (p === this._selected) {
                this._renderer.mesh.setColorAt(i, ParticleInspector.COL_SELECTED)
            } else if (r2 < h2) {
                this._renderer.mesh.setColorAt(i, ParticleInspector.COL_NEIGHBOR)
            } else {
                this._renderer.mesh.setColorAt(i, ParticleInspector.COL_NORMAL)
            }
        }

        if (this._renderer.mesh.instanceColor) {
            this._renderer.mesh.instanceColor.needsUpdate = true
        }
    }

    // ─── Panel HTML ───────────────────────────────────────────
    private _createPanel(): HTMLDivElement {
        const div = document.createElement('div')
        div.style.cssText = `
            display: none;
            position: fixed;
            bottom: 24px;
            left: 50%;
            transform: translateX(-50%);
            background: rgba(0, 0, 0, 0.80);
            border: 1px solid rgba(255, 170, 0, 0.6);
            border-radius: 10px;
            padding: 10px 24px;
            color: rgba(255,255,255,0.9);
            font: 13px/1 monospace;
            backdrop-filter: blur(8px);
            z-index: 2000;
            flex-direction: row;
            align-items: center;
            gap: 20px;
            white-space: nowrap;
            pointer-events: none;
        `
        div.innerHTML = `
            <span style="color:#ffaa00;font-weight:bold">● Particule inspectée</span>
            <span>ρ = <span id="ins-rho" style="color:#ffdd88">—</span></span>
            <span>p = <span id="ins-p"   style="color:#ffdd88">—</span></span>
            <span>|v| = <span id="ins-v" style="color:#ffdd88">—</span></span>
            <span style="color:#ff6622">⬤</span>
            <span>voisines : <span id="ins-n" style="color:#ff9966">—</span></span>
        `
        return div
    }

    private _updatePanel(particles: Particle[]): void {
        if (!this._selected) return

        const p = this._selected
        const h2 = this._h * this._h
        const sp = p.position
        let n = 0

        for (const q of particles) {
            if (q === p) continue
            const dx = q.position.x - sp.x
            const dy = q.position.y - sp.y
            const dz = q.position.z - sp.z
            if (dx * dx + dy * dy + dz * dz < h2) n++
        }

        const speed = Math.sqrt(p.velocity.x ** 2 + p.velocity.y ** 2 + p.velocity.z ** 2)

        // getElementById fonctionne car le panel est dans le DOM
        document.getElementById('ins-rho')!.textContent = p.density.toFixed(1)
        document.getElementById('ins-p')!.textContent = p.pressure.toFixed(1)
        document.getElementById('ins-v')!.textContent = speed.toFixed(3)
        document.getElementById('ins-n')!.textContent = n.toString()
    }

    // ─── API publique ─────────────────────────────────────────
    setH(h: number): void {
        this._h = h
        const geo = new THREE.EdgesGeometry(new THREE.SphereGeometry(h, 24, 16))
        this._hSphere.geometry.dispose()
        this._hSphere.geometry = geo
    }

    reset(particles: Particle[]): void {
        this._deselect(particles)
    }

    dispose(): void {
        this._hSphere.geometry.dispose()
            ; (this._hSphere.material as THREE.Material).dispose()
        this._selectedMarker.geometry.dispose()
            ; (this._selectedMarker.material as THREE.Material).dispose()
        this._panel.remove()
    }
}
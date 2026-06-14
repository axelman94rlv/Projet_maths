import * as THREE from 'three'
import { Particle } from '../physics/Particle'

/**
 * ─────────────────────────────────────────────────────────────
 *  FLUID RENDERER
 * ─────────────────────────────────────────────────────────────
 *
 *  Synchronise l'état des particules SPH vers des objets Three.js.
 *
 *  Stratégie : InstancedMesh
 *  ─────────────────────────
 *  Au lieu de créer un Mesh par particule (coûteux en draw calls),
 *  on utilise THREE.InstancedMesh : un seul draw call pour toutes
 *  les particules. Chaque instance a sa propre matrice de transformation.
 *
 *  Color mapping :
 *  ───────────────
 *  On colore chaque particule selon sa vélocité (speed) :
 *   lent  → bleu profond  (#1a4bff)
 *   rapide → cyan clair   (#00eeff)
 *
 *  Cela donne un retour visuel immédiat de la dynamique du fluide.
 */

// Palette par défaut (eau)
const DEFAULT_SLOW = 0x1a4bff
const DEFAULT_FAST = 0x00eeff

export class FluidRenderer {
    mesh: THREE.InstancedMesh
    skipColorUpdate = false

    // Couleurs courantes — modifiables via setPalette()
    private _slow = new THREE.Color(DEFAULT_SLOW)
    private _fast = new THREE.Color(DEFAULT_FAST)

    // Réutilisés à chaque frame pour éviter les allocations
    private _color = new THREE.Color()
    private _dummy = new THREE.Object3D()

    constructor(scene: THREE.Scene, particleCount: number, particleRadius: number = 0.06) {

        // ─── Géométrie : icosphère basse résolution ──────────────
        // IcosahedronGeometry(radius, detail)
        // detail=1 → 20 faces, bon compromis perf/visuel
        const geo = new THREE.IcosahedronGeometry(particleRadius, 1)

        // ─── Material : transparent + reflets ────────────────────
        const mat = new THREE.MeshPhysicalMaterial({
            color: 0x2288ff,
            emissive: 0x001133,
            emissiveIntensity: 0.3,
            metalness: 0.0,
            roughness: 0.05,
            transmission: 0.6,       // effet verre / eau
            thickness: 0.5,
            transparent: true,
            opacity: 0.85,
            depthWrite: false,        // évite les artefacts de tri avec transparent
        })

        // ─── InstancedMesh ───────────────────────────────────────
        this.mesh = new THREE.InstancedMesh(geo, mat, particleCount)
        this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
        this.mesh.castShadow = true

        // Couleurs par instance
        this.mesh.instanceColor = new THREE.InstancedBufferAttribute(
            new Float32Array(particleCount * 3),
            3
        )

        scene.add(this.mesh)
    }

    /**
     * Appelé à chaque frame — met à jour les matrices et couleurs
     * de toutes les instances en fonction des positions SPH courantes.
     *
     * O(n) : une passe sur toutes les particules.
     */
    update(particles: Particle[], maxSpeed: number = 5.0): void {
        for (let i = 0; i < particles.length; i++) {
            const p = particles[i]

            // ── Position ──
            this._dummy.position.set(p.position.x, p.position.y, p.position.z)
            this._dummy.updateMatrix()
            this.mesh.setMatrixAt(i, this._dummy.matrix)

            // ── Couleur selon vélocité ──
            const speed = Math.min(
                Math.sqrt(p.velocity.x ** 2 + p.velocity.y ** 2 + p.velocity.z ** 2),
                maxSpeed
            )
            const t = speed / maxSpeed   // 0 = lent, 1 = rapide
            this._color.lerpColors(this._slow, this._fast, t)
            this.mesh.setColorAt(i, this._color)
        }

        // Notifie Three.js que les buffers ont changé
        this.mesh.instanceMatrix.needsUpdate = true
        if (this.mesh.instanceColor) {
            this.mesh.instanceColor.needsUpdate = true
        }
    }

    /**
     * Change la palette de couleurs (lent → rapide).
     * Les couleurs sont en hex (0xRRGGBB).
     */
    setPalette(slow: number, fast: number): void {
        this._slow.setHex(slow)
        this._fast.setHex(fast)
    }

    dispose(): void {
        this.mesh.geometry.dispose()
            ; (this.mesh.material as THREE.Material).dispose()
    }
}
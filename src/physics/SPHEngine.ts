import { Particle } from './Particle'
import { Vec3 } from '../utils/Vec3'
import { Collider } from './Collider'
import { buildKernelConsts, KernelConsts } from './Kernels'
import { SpatialGrid } from './SpatialGrid'

/**
 * ─────────────────────────────────────────────────────────────
 *  PARAMÈTRES DE SIMULATION SPH
 * ─────────────────────────────────────────────────────────────
 *
 *  h            : rayon d'influence du kernel (≈ "portée" d'une particule)
 *  restDensity  : densité au repos ρ₀ — calibrée automatiquement à l'init
 *  k            : rigidité (stiffness) — résistance à la compression
 *  mu           : viscosité dynamique μ
 *  damping      : amortissement global (stabilité numérique)
 *  gravity      : vecteur de gravité monde
 *  maxVelocity  : clamp de vitesse pour éviter l'explosion numérique
 *  particleMass : masse de chaque particule
 */
export interface SPHConfig {
    h: number
    restDensity: number
    k: number
    mu: number
    damping: number
    gravity: Vec3
    maxVelocity: number
    particleRadius: number
    particleMass: number
    xsph: number          // intensité du lissage XSPH (0 = off, 0.3 typique)
}

export const DEFAULT_CONFIG: SPHConfig = {
    h: 0.35,
    restDensity: 1000,
    k: 30,
    mu: 0.5,
    damping: 0.99,
    gravity: new Vec3(0, -9.81, 0),
    maxVelocity: 5.0,
    particleRadius: 0.05,
    particleMass: 1.0,
    xsph: 0.4,
}

// ─────────────────────────────────────────────────────────────

export class SPHEngine {
    particles: Particle[] = []
    config: SPHConfig
    collider: Collider | null = null

    private _kc: KernelConsts
    private _grid: SpatialGrid

    // Buffers réutilisés pour XSPH (évite l'allocation par frame)
    private _xsphDvX: Float32Array = new Float32Array(0)
    private _xsphDvY: Float32Array = new Float32Array(0)
    private _xsphDvZ: Float32Array = new Float32Array(0)

    constructor(config: Partial<SPHConfig> = {}) {
        this.config = { ...DEFAULT_CONFIG, ...config }
        this._kc = buildKernelConsts(this.config.h)
        this._grid = new SpatialGrid(this.config.h)
    }

    /**
     * Change le rayon de lissage h et reconstruit les constantes
     * kernel + la grille spatiale. Appelé quand on change le nombre
     * de particules (h doit suivre l'espacement).
     */
    setSmoothingRadius(h: number): void {
        this.config.h = h
        this._kc = buildKernelConsts(h)
        this._grid = new SpatialGrid(h)
    }

    private _ensureXsphBuffers(): void {
        const n = this.particles.length
        if (this._xsphDvX.length < n) {
            this._xsphDvX = new Float32Array(n)
            this._xsphDvY = new Float32Array(n)
            this._xsphDvZ = new Float32Array(n)
        }
    }

    // ─── Initialisation ────────────────────────────────────────

    /**
     * Initialise une grille régulière de particules, puis calibre
     * restDensity = densité moyenne mesurée → pression ≈ 0 au démarrage.
     */
    initGrid(
        countX: number,
        countY: number,
        countZ: number,
        spacing: number,
        offset: Vec3 = Vec3.zero()
    ): void {
        this.particles = []
        const m = this.config.particleMass
        for (let ix = 0; ix < countX; ix++) {
            for (let iy = 0; iy < countY; iy++) {
                for (let iz = 0; iz < countZ; iz++) {
                    this.particles.push(new Particle(new Vec3(
                        offset.x + ix * spacing,
                        offset.y + iy * spacing,
                        offset.z + iz * spacing
                    ), m))
                }
            }
        }
        this._calibrateRestDensity()
    }

    /**
     * Calibre restDensity sur le MAX de densité mesurée au repos.
     *
     * Pourquoi le max et pas la moyenne ?
     *  - Au spawn, les particules au CŒUR du nuage ont le plus de voisins
     *    → leur densité reflète la vraie densité interne du fluide.
     *  - Les particules en BORD ont moins de voisins → tirent la moyenne vers le bas.
     *  - Une ρ₀ sous-estimée fait monter la pression dès la moindre compression
     *    → fluide qui "rebondit" partout. Le max corrige ça.
     */
    private _calibrateRestDensity(): void {
        if (this.particles.length === 0) return
        this._grid.build(this.particles)
        this._computeDensity()
        let maxDensity = 0
        for (const p of this.particles) {
            if (p.density > maxDensity) maxDensity = p.density
        }
        this.config.restDensity = maxDensity
    }

    // ─── Boucle principale SPH ─────────────────────────────────

    /**
     *  Pipeline complet, appelé à chaque sous-pas physique :
     *
     *   1. Reconstruction de la grille spatiale (recherche voisins O(n))
     *   2. Densité   ρᵢ = Σⱼ mⱼ · W_poly6(|xᵢ−xⱼ|²)
     *   3. Pression  pᵢ = max(0, k·(ρᵢ − ρ₀))    [équation d'état]
     *   4. Forces    a = −∇p/ρ + μ∇²u/ρ + g       [Navier-Stokes]
     *   5. Euler semi-implicite  v += a·dt ; x += v·dt
     *   6. Collisions avec le contenant (parois du cube)
     */
    step(dt: number): void {
        if (this.particles.length === 0) return

        this._grid.build(this.particles)
        this._computeDensity()
        this._computePressure()
        this._computeForces()
        this._integrateVelocity(dt)
        this._xsphSmooth()           // lissage des vitesses entre voisines (anti-oscillation)
        this._dampAndClamp()
        this._integratePosition(dt)
        this._resolveCollisions()
    }

    // ─── Passe 1 : Densité (kernel Poly6) ──────────────────────
    //   ρᵢ = Σⱼ mⱼ · (315/(64π h⁹)) · (h² − r²)³
    private _computeDensity(): void {
        const kc = this._kc
        const m = this.config.particleMass

        for (let i = 0; i < this.particles.length; i++) {
            const p = this.particles[i]
            const neighbors = this._grid.getNeighborsFill(p, this.particles)

            let density = 0
            for (let n = 0; n < neighbors.length; n++) {
                const q = neighbors[n]
                const dx = p.position.x - q.position.x
                const dy = p.position.y - q.position.y
                const dz = p.position.z - q.position.z
                const r2 = dx * dx + dy * dy + dz * dz
                if (r2 < kc.h2) {
                    const diff = kc.h2 - r2
                    density += m * kc.poly6 * diff * diff * diff
                }
            }
            p.density = density
        }
    }

    // ─── Passe 2 : Pression (équation d'état) ──────────────────
    //   pᵢ = max(0, k · (ρᵢ − ρ₀))
    //   Le clamp ≥ 0 évite les forces d'attraction (instabilité de tension)
    private _computePressure(): void {
        const { restDensity, k } = this.config
        for (let i = 0; i < this.particles.length; i++) {
            const p = this.particles[i]
            p.pressure = Math.max(0, k * (p.density - restDensity))
        }
    }

    // ─── Passe 3 : Forces (Spiky + Viscosité + gravité) ────────
    //   a_pression  = −(1/ρᵢ) Σⱼ mⱼ (pᵢ+pⱼ)/(2ρⱼ) · ∇W_spiky(rᵢⱼ)
    //   a_viscosité =  (μ/ρᵢ) Σⱼ mⱼ (vⱼ−vᵢ)/ρⱼ · ∇²W_visc(|rᵢⱼ|)
    //   a_total     =  a_pression + a_viscosité + g
    private _computeForces(): void {
        const { mu, gravity, particleMass: m } = this.config
        const kc = this._kc

        for (let i = 0; i < this.particles.length; i++) {
            const p = this.particles[i]
            const neighbors = this._grid.getNeighborsFill(p, this.particles)

            let fpx = 0, fpy = 0, fpz = 0   // accumulation pression
            let fvx = 0, fvy = 0, fvz = 0   // accumulation viscosité

            for (let n = 0; n < neighbors.length; n++) {
                const q = neighbors[n]
                if (q === p) continue

                const dx = p.position.x - q.position.x
                const dy = p.position.y - q.position.y
                const dz = p.position.z - q.position.z
                const r2 = dx * dx + dy * dy + dz * dz
                if (r2 >= kc.h2 || r2 < 1e-12) continue

                const r = Math.sqrt(r2)
                const qDens = q.density > 1e-6 ? q.density : 1e-6

                // ── Pression : ∇W_spiky(rᵢⱼ) = spikyConst · (h−r)² · (rᵢⱼ/r)
                const hMinusR = kc.h - r
                const spikyCoeff = kc.spiky * hMinusR * hMinusR / r   // négatif
                const pTerm = m * (p.pressure + q.pressure) / (2 * qDens)
                fpx += pTerm * spikyCoeff * dx
                fpy += pTerm * spikyCoeff * dy
                fpz += pTerm * spikyCoeff * dz

                // ── Viscosité : ∇²W_visc(r) = viscConst · (h−r)
                const viscLap = kc.visc * hMinusR
                const vTerm = m * viscLap / qDens
                fvx += vTerm * (q.velocity.x - p.velocity.x)
                fvy += vTerm * (q.velocity.y - p.velocity.y)
                fvz += vTerm * (q.velocity.z - p.velocity.z)
            }

            const pDens = p.density > 1e-6 ? p.density : 1e-6

            // Boost ×3 sur μ∇²u : à nos échelles (densité ~200 au lieu des 1000
            // standards), le terme NS pur est faible. On le ramène à une amplitude
            // visible. C'est un facteur de cadrage, pas un changement de physique.
            const muEff = mu * 3
            p.force.x = -fpx / pDens + muEff * fvx / pDens + gravity.x
            p.force.y = -fpy / pDens + muEff * fvy / pDens + gravity.y
            p.force.z = -fpz / pDens + muEff * fvz / pDens + gravity.z
        }
    }

    // ─── Passe 4a : vitesse ← vitesse + accélération · dt ──────
    private _integrateVelocity(dt: number): void {
        for (let i = 0; i < this.particles.length; i++) {
            const p = this.particles[i]
            p.velocity.x += p.force.x * dt
            p.velocity.y += p.force.y * dt
            p.velocity.z += p.force.z * dt
        }
    }

    // ─── Passe 4b : XSPH velocity smoothing (Monaghan 1992) ────
    //
    //  vᵢ ← vᵢ + ε Σⱼ (mⱼ/ρⱼ) (vⱼ − vᵢ) · W_poly6(rᵢⱼ)
    //
    //  Effet : chaque particule se rapproche de la vitesse moyenne
    //          pondérée de ses voisines. Tue les oscillations de
    //          pression à haute fréquence sans amortir le flux global.
    //          C'est LA technique standard pour stabiliser WCSPH.
    private _xsphSmooth(): void {
        // ── Couplage μ ↔ XSPH ─────────────────────────────────
        //
        //  Le terme μ∇²u de Navier-Stokes, traduit en SPH discret,
        //  donne une viscosité trop faible à nos échelles : doubler μ
        //  n'a quasiment aucun effet visuel.
        //
        //  XSPH (lissage de vitesse pondéré par les voisines) représente
        //  exactement la MÊME physique mais avec un effet mathématiquement
        //  plus puissant sur des particules discrètes.
        //
        //  → on alloue à XSPH une fraction du slider μ : c'est lui qui rend
        //    le "miel" visiblement miel.
        //
        //  Base XSPH (config.xsph) reste comme garde-fou anti-oscillation.
        const eps = this.config.xsph + this.config.mu * 0.025
        if (eps <= 0) return

        const kc = this._kc
        const m = this.config.particleMass
        const N = this.particles.length

        this._ensureXsphBuffers()
        const dvx = this._xsphDvX
        const dvy = this._xsphDvY
        const dvz = this._xsphDvZ

        for (let i = 0; i < N; i++) {
            const p = this.particles[i]
            const neighbors = this._grid.getNeighborsFill(p, this.particles)

            let sx = 0, sy = 0, sz = 0
            for (let n = 0; n < neighbors.length; n++) {
                const q = neighbors[n]
                if (q === p) continue
                const dx = p.position.x - q.position.x
                const dy = p.position.y - q.position.y
                const dz = p.position.z - q.position.z
                const r2 = dx * dx + dy * dy + dz * dz
                if (r2 >= kc.h2) continue
                const qDens = q.density > 1e-6 ? q.density : 1e-6
                const diff = kc.h2 - r2
                const W = kc.poly6 * diff * diff * diff
                const f = m * W / qDens
                sx += f * (q.velocity.x - p.velocity.x)
                sy += f * (q.velocity.y - p.velocity.y)
                sz += f * (q.velocity.z - p.velocity.z)
            }
            dvx[i] = eps * sx
            dvy[i] = eps * sy
            dvz[i] = eps * sz
        }

        for (let i = 0; i < N; i++) {
            const p = this.particles[i]
            p.velocity.x += dvx[i]
            p.velocity.y += dvy[i]
            p.velocity.z += dvz[i]
        }
    }

    // ─── Passe 4c : amortissement global + clamp ──────────────
    private _dampAndClamp(): void {
        const { damping, maxVelocity } = this.config
        const maxV2 = maxVelocity * maxVelocity

        for (let i = 0; i < this.particles.length; i++) {
            const p = this.particles[i]

            p.velocity.x *= damping
            p.velocity.y *= damping
            p.velocity.z *= damping

            const v2 =
                p.velocity.x * p.velocity.x +
                p.velocity.y * p.velocity.y +
                p.velocity.z * p.velocity.z
            if (v2 > maxV2) {
                const s = maxVelocity / Math.sqrt(v2)
                p.velocity.x *= s
                p.velocity.y *= s
                p.velocity.z *= s
            }
        }
    }

    // ─── Passe 4d : position ← position + vitesse · dt ─────────
    private _integratePosition(dt: number): void {
        for (let i = 0; i < this.particles.length; i++) {
            const p = this.particles[i]
            p.position.x += p.velocity.x * dt
            p.position.y += p.velocity.y * dt
            p.position.z += p.velocity.z * dt
        }
    }

    // ─── Passe 5 : Collisions avec le contenant ───────────────

    private _resolveCollisions(): void {
        if (!this.collider) return
        for (const p of this.particles) {
            this.collider.collide(p)
        }
    }
}

import { useEffect, useRef, useState } from "react"
import * as THREE from "three"
import { OrbitControls } from "three/addons/controls/OrbitControls.js"
import type { LoadedMaterial, LoadedModel } from "@/lib/modelLoader"

type Props = {
  model: LoadedModel
}

type ViewerHandle = {
  resetCamera: () => void
  setWireframe: (value: boolean) => void
}

function createMaterial(
  m: LoadedMaterial,
  renderer: THREE.WebGLRenderer,
  wireframe: boolean,
): THREE.MeshStandardMaterial {
  let map: THREE.DataTexture | undefined
  if (m.diffuse) {
    const rgba = m.diffuse.rgba
    const pixels = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength)
    map = new THREE.DataTexture(pixels, m.diffuse.width, m.diffuse.height, THREE.RGBAFormat, THREE.UnsignedByteType)
    // DDS rows are top-first and BigWorld UVs are DirectX-style (V=0 at top).
    map.flipY = false
    map.colorSpace = THREE.SRGBColorSpace
    map.wrapS = THREE.RepeatWrapping
    map.wrapT = THREE.RepeatWrapping
    map.magFilter = THREE.LinearFilter
    map.minFilter = THREE.LinearMipmapLinearFilter
    map.generateMipmaps = true
    map.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy())
    map.needsUpdate = true
  }

  let alphaTest = 0
  if (m.alphaTest) {
    alphaTest = Math.min(0.99, Math.max(0, m.alphaReference / 255))
  }

  const material = new THREE.MeshStandardMaterial({
    map,
    roughness: 0.82,
    metalness: 0.04,
    // Game geometry is left-handed D3D; DoubleSide avoids culling/winding differences.
    side: THREE.DoubleSide,
    alphaTest,
    transparent: false,
    wireframe,
  })
  if (!m.diffuse) {
    material.color.setRGB(m.color[0], m.color[1], m.color[2], THREE.SRGBColorSpace)
  } else {
    material.color.setRGB(1, 1, 1)
  }
  return material
}

function computeBounds(model: LoadedModel): { center: THREE.Vector3; radius: number } {
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (const mesh of model.meshes) {
    const p = mesh.positions
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i]
      const y = p[i + 1]
      const z = p[i + 2]
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (z < minZ) minZ = z
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
      if (z > maxZ) maxZ = z
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
    return { center: new THREE.Vector3(0, 0, 0), radius: 1 }
  }
  const center = new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2)
  const dx = maxX - minX
  const dy = maxY - minY
  const dz = maxZ - minZ
  const radius = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz) / 2, 0.05)
  return { center, radius }
}

export default function ModelViewer({ model }: Props) {
  const mountRef = useRef<HTMLDivElement | null>(null)
  const viewerRef = useRef<ViewerHandle | null>(null)
  const wireframeRef = useRef(false)
  const [wireframe, setWireframe] = useState(false)
  const [webglError, setWebglError] = useState<string | null>(null)

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return
    setWebglError(null)

    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" })
    } catch (e) {
      setWebglError(`Не удалось создать WebGL-контекст: ${e instanceof Error ? e.message : String(e)}`)
      return
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.05
    renderer.domElement.style.display = "block"
    renderer.domElement.style.width = "100%"
    renderer.domElement.style.height = "100%"
    mount.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    scene.background = new THREE.Color(0x0e131b)

    const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000)
    const { center, radius } = computeBounds(model)

    const dir = new THREE.Vector3(0.9, 0.32, 1.7).normalize()
    const fov = THREE.MathUtils.degToRad(camera.fov)
    const distance = (radius / Math.sin(fov / 2)) * 1.15
    const initialPosition = center.clone().add(dir.multiplyScalar(distance))
    camera.near = Math.max(radius / 1000, 0.001)
    camera.far = Math.max(radius * 100, 100)
    camera.position.copy(initialPosition)
    camera.lookAt(center)
    camera.updateProjectionMatrix()

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.target.copy(center)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.rotateSpeed = 0.78
    controls.zoomSpeed = 0.85
    controls.panSpeed = 0.75
    controls.screenSpacePanning = true
    controls.minDistance = radius * 0.12
    controls.maxDistance = radius * 45
    controls.update()

    scene.add(new THREE.HemisphereLight(0xffffff, 0x46546b, 2.0))

    const addDirectional = (color: number, intensity: number, pos: THREE.Vector3) => {
      const light = new THREE.DirectionalLight(color, intensity)
      light.position.copy(pos)
      light.target.position.copy(center)
      scene.add(light)
      scene.add(light.target)
    }
    addDirectional(0xfff3e4, 2.6, center.clone().add(new THREE.Vector3(radius * 2.6, radius * 3.4, radius * 2.8)))
    addDirectional(0x9cc2ff, 1.05, center.clone().add(new THREE.Vector3(-radius * 3.0, radius * 0.8, radius * -2.2)))
    addDirectional(0xffddb8, 0.75, center.clone().add(new THREE.Vector3(-radius * 1.2, radius * 2.2, radius * -3.0)))

    const materials = model.materials.length > 0
      ? model.materials.map((m) => createMaterial(m, renderer, wireframeRef.current))
      : [new THREE.MeshStandardMaterial({ color: 0xbcc5d4, roughness: 0.82, metalness: 0.04, side: THREE.DoubleSide })]
    const geometries: THREE.BufferGeometry[] = []
    const group = new THREE.Group()

    for (const mesh of model.meshes) {
      if (mesh.positions.length === 0 || mesh.indices.length === 0) continue
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3))

      let normals = mesh.normals
      if (normals.length !== mesh.positions.length) {
        normals = new Float32Array(mesh.positions.length)
      }
      let allZero = true
      for (let i = 0; i < normals.length; i++) {
        const n = normals[i]
        if (Number.isFinite(n) && Math.abs(n) > 1e-7) { allZero = false; break }
      }
      if (allZero) {
        // Let Three compute normals after positions/indices are set.
        geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(mesh.positions.length), 3))
      } else {
        geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3))
      }

      let uvs = mesh.uvs
      if (uvs.length !== mesh.vertexCount * 2) {
        uvs = new Float32Array(mesh.vertexCount * 2)
      }
      geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2))
      geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1))

      if (mesh.groups.length > 0) {
        for (const g of mesh.groups) {
          const maxCount = Math.max(0, mesh.indices.length - g.start)
          const count = Math.min(g.count, maxCount)
          if (count <= 0) continue
          const matIndex = Math.min(Math.max(0, g.materialIndex), materials.length - 1)
          geometry.addGroup(g.start, count, matIndex)
        }
      }
      if (geometry.groups.length === 0) {
        geometry.addGroup(0, mesh.indices.length, 0)
      }
      if (allZero) geometry.computeVertexNormals()
      geometry.computeBoundingBox()
      geometry.computeBoundingSphere()

      const obj = new THREE.Mesh(geometry, materials)
      geometries.push(geometry)
      group.add(obj)
    }
    scene.add(group)

    const resize = () => {
      const el = mountRef.current
      if (!el) return
      const w = Math.max(1, el.clientWidth)
      const h = Math.max(1, el.clientHeight)
      renderer.setSize(w, h, false)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
    }
    const resizeObserver = new ResizeObserver(() => resize())
    resizeObserver.observe(mount)
    resize()

    let raf = 0
    const renderFrame = () => {
      raf = requestAnimationFrame(renderFrame)
      controls.update()
      renderer.render(scene, camera)
    }
    renderFrame()

    const handle: ViewerHandle = {
      resetCamera: () => {
        camera.position.copy(initialPosition)
        controls.target.copy(center)
        controls.update()
      },
      setWireframe: (value: boolean) => {
        for (const material of materials) {
          material.wireframe = value
          material.needsUpdate = true
        }
      },
    }
    viewerRef.current = handle

    return () => {
      cancelAnimationFrame(raf)
      resizeObserver.disconnect()
      controls.dispose()
      if (viewerRef.current === handle) viewerRef.current = null
      for (const geometry of geometries) geometry.dispose()
      for (const material of materials) {
        material.map?.dispose()
        material.dispose()
      }
      renderer.dispose()
      renderer.forceContextLoss()
      if (renderer.domElement.parentElement === mount) mount.removeChild(renderer.domElement)
    }
  }, [model])

  function toggleWireframe() {
    const next = !wireframe
    setWireframe(next)
    wireframeRef.current = next
    viewerRef.current?.setWireframe(next)
  }

  const texturesInfo = model.stats.texturesMissing > 0
    ? `${model.stats.texturesLoaded} (не найдено: ${model.stats.texturesMissing})`
    : `${model.stats.texturesLoaded}`

  return (
    <div className="relative h-full min-h-0 w-full overflow-hidden bg-[#0e131b]">
      <div ref={mountRef} className="absolute inset-0" />
      {webglError ? (
        <div className="flex h-full items-center justify-center p-6 text-center text-sm text-red-300">{webglError}</div>
      ) : (
        <>
          <div className="pointer-events-none absolute left-3 top-3 max-w-[62%] rounded-md border border-white/10 bg-black/45 px-3 py-2 text-[11px] leading-4 text-slate-200 backdrop-blur-sm">
            <div>
              Меши: {model.stats.meshes} · Треугольники: {model.stats.triangles.toLocaleString("ru-RU")} · Текстуры: {texturesInfo}
            </div>
            <div className="mt-0.5 truncate text-slate-400" title={model.primitivesPath}>
              {model.primitivesPath}
            </div>
            {model.warnings.length > 0 && (
              <div
                className="mt-1 max-h-16 overflow-hidden text-amber-300/90"
                title={model.warnings.join("\n")}
              >
                ⚠ {model.warnings[0]}{model.warnings.length > 1 ? ` (+${model.warnings.length - 1})` : ""}
              </div>
            )}
          </div>
          <div className="absolute right-3 top-3 flex items-center gap-1.5">
            <button
              type="button"
              className="rounded-md border border-white/15 bg-black/50 px-2.5 py-1.5 text-[11px] text-slate-200 backdrop-blur-sm transition-colors hover:bg-black/70"
              onClick={() => viewerRef.current?.resetCamera()}
            >
              Сброс камеры
            </button>
            <button
              type="button"
              className={`rounded-md border px-2.5 py-1.5 text-[11px] backdrop-blur-sm transition-colors ${
                wireframe
                  ? "border-sky-400/60 bg-sky-500/30 text-sky-100"
                  : "border-white/15 bg-black/50 text-slate-200 hover:bg-black/70"
              }`}
              onClick={toggleWireframe}
            >
              Каркас
            </button>
          </div>
          <div className="pointer-events-none absolute bottom-2 left-3 text-[11px] text-slate-400/80">
            ЛКМ — вращение · колесо — масштаб · ПКМ — сдвиг
          </div>
        </>
      )}
    </div>
  )
}

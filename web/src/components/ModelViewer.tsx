import { useEffect, useRef, useState } from "react"
import * as THREE from "three"
import { OrbitControls } from "three/addons/controls/OrbitControls.js"
import { loadAnimationByPath, type LoadedMaterial, type LoadedModel, type AnimationFile } from "@/lib/modelLoader"
import { animationDuration, sampleInterpolatedChannel } from "@/lib/animation"

type Props = {
  model: LoadedModel
}

type ViewerHandle = {
  resetCamera: () => void
}

function mapD3dBlendFactor(factor: number): number {
  switch (factor) {
    case 1: return THREE.ZeroFactor
    case 2: return THREE.OneFactor
    case 3: return THREE.SrcColorFactor
    case 4: return THREE.OneMinusSrcColorFactor
    case 5: return THREE.SrcAlphaFactor
    case 6: return THREE.OneMinusSrcAlphaFactor
    case 7: return THREE.DstAlphaFactor
    case 8: return THREE.OneMinusDstAlphaFactor
    case 9: return THREE.DstColorFactor
    case 10: return THREE.OneMinusDstColorFactor
    case 11: return THREE.SrcAlphaSaturateFactor
    default: return THREE.OneFactor
  }
}

function createMaterial(
  m: LoadedMaterial,
  renderer: THREE.WebGLRenderer,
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
  if (m.alphaTest && m.alphaReference > 0) {
    alphaTest = Math.min(0.99, Math.max(0, m.alphaReference / 255))
  }

  const material = new THREE.MeshStandardMaterial({
    map,
    roughness: 0.82,
    metalness: 0.04,
    side: m.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    alphaTest,
    transparent: m.alphaBlend,
    depthWrite: m.depthWrite !== false,
  })
  if (m.alphaBlend) {
    const src = mapD3dBlendFactor(m.srcBlend)
    const dst = mapD3dBlendFactor(m.destBlend)
    material.blending = THREE.CustomBlending
    material.blendEquation = THREE.AddEquation
    material.blendSrc = src as THREE.BlendingSrcFactor
    material.blendDst = dst as THREE.BlendingDstFactor
    material.blendSrcAlpha = src as THREE.BlendingSrcFactor
    material.blendDstAlpha = dst as THREE.BlendingDstFactor
  }
  if (!m.diffuse) {
    material.color.setRGB(m.color[0], m.color[1], m.color[2], THREE.SRGBColorSpace)
  } else {
    material.color.setRGB(1, 1, 1)
  }
  return material
}

// Some BigWorld clips (e.g. scene-scripted actions) store the root bone at world
// coordinates far from the model origin. For preview, shift the whole model group
// horizontally so the clip starts centered at the origin, while keeping root-motion
// deltas and the vertical hip height intact.
function computeAnimationRootStartOffset(anim: AnimationFile, nodes: LoadedModel["nodes"]): THREE.Vector3 {
  const offset = new THREE.Vector3()
  const list = nodes || []
  if (list.length === 0) return offset
  const nodeByName = new Map<string, LoadedModel["nodes"][number]>()
  for (const n of list) {
    const k = n.identifier.toLowerCase()
    if (!nodeByName.has(k)) nodeByName.set(k, n)
  }
  const interp = new Map<string, Extract<AnimationFile["channels"][number], { kind: "interpolated" }>>()
  for (const ch of anim.channels) {
    if (ch.kind !== "interpolated") continue
    const k = ch.name.toLowerCase()
    // Moo::Animation name->channel map keeps the first channel on duplicate names
    // (std::map insert in sub_1403C84B0; lookup sub_1403C86D0).
    if (!interp.has(k)) interp.set(k, ch)
  }
  const isSceneRoot = (n: LoadedModel["nodes"][number]) => n.identifier.toLowerCase() === "scene root"
  const hasChannel = (n: LoadedModel["nodes"][number]) => interp.has(n.identifier.toLowerCase())
  const depthOf = (n: LoadedModel["nodes"][number]) => {
    let d = 0
    let parentName = n.parent
    let guard = 0
    while (parentName && guard++ < 64) {
      d++
      const pn = nodeByName.get(parentName.toLowerCase())
      if (!pn) break
      parentName = pn.parent
    }
    return d
  }
  // Only a single skeleton root near the top of the hierarchy represents a
  // scene-space root clip. Clips that only animate scattered local bones (for
  // example face/hair bones deep in the skeleton) must not be recentered.
  const topAnimated = list.filter((n) => {
    if (isSceneRoot(n) || !hasChannel(n)) return false
    let parentName = n.parent
    let guard = 0
    while (parentName && guard++ < 64) {
      const pn = nodeByName.get(parentName.toLowerCase())
      if (!pn) break
      if (!isSceneRoot(pn) && hasChannel(pn)) return false
      parentName = pn.parent
    }
    return true
  })
  const root = topAnimated.length === 1 && depthOf(topAnimated[0]) <= 2 ? topAnimated[0] : undefined
  if (!root) return offset
  const rootPose = sampleInterpolatedChannel(interp.get(root.identifier.toLowerCase())!, 0)
  const t = new THREE.Vector3(rootPose.t[0], rootPose.t[1], rootPose.t[2])
  if (!Number.isFinite(t.x) || !Number.isFinite(t.z)) return offset

  // Apply animated ancestors (normally Scene Root) using frame 0.
  const chain: LoadedModel["nodes"] = []
  let parentName = root.parent
  let guard = 0
  while (parentName && guard++ < 32) {
    const pn = nodeByName.get(parentName.toLowerCase())
    if (!pn) break
    chain.push(pn)
    parentName = pn.parent
  }
  for (let i = chain.length - 1; i >= 0; i--) {
    const pn = chain[i]
    const ch = interp.get(pn.identifier.toLowerCase())
    if (!ch) continue
    const p = sampleInterpolatedChannel(ch, 0)
    const q = new THREE.Quaternion(p.q[0], p.q[1], p.q[2], p.q[3])
    if (!Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z) || !Number.isFinite(q.w) || q.lengthSq() < 1e-10) {
      q.set(0, 0, 0, 1)
    }
    q.normalize()
    const s = new THREE.Vector3(
      Number.isFinite(p.s[0]) ? p.s[0] : 1,
      Number.isFinite(p.s[1]) ? p.s[1] : 1,
      Number.isFinite(p.s[2]) ? p.s[2] : 1,
    )
    const pt = new THREE.Vector3(
      Number.isFinite(p.t[0]) ? p.t[0] : 0,
      Number.isFinite(p.t[1]) ? p.t[1] : 0,
      Number.isFinite(p.t[2]) ? p.t[2] : 0,
    )
    t.multiply(s).applyQuaternion(q).add(pt)
  }
  if (Number.isFinite(t.x) && Number.isFinite(t.z)) offset.set(t.x, 0, t.z)
  return offset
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
  const [showTextures, setShowTextures] = useState(true)
  const [selectedAnimation, setSelectedAnimation] = useState<string | null>(null)
  const [animData, setAnimData] = useState<AnimationFile | null>(null)
  const [animError, setAnimError] = useState<string | null>(null)
  const [animTime, setAnimTime] = useState(0)
  const [animPlaying, setAnimPlaying] = useState(false)
  const [animSpeed, setAnimSpeed] = useState(1)
  const [animMatchInfo, setAnimMatchInfo] = useState<string>("")
  const [webglError, setWebglError] = useState<string | null>(null)
  const materialsRef = useRef<THREE.MeshStandardMaterial[]>([])
  const modelMaterialsRef = useRef<LoadedMaterial[]>([])
  const animDataRef = useRef<AnimationFile | null>(null)
  const animTimeRef = useRef(0)
  const animPlayingRef = useRef(false)
  const animSpeedRef = useRef(1)
  const animDebugRef = useRef<THREE.Group | null>(null)
  const animLastTsRef = useRef<number | null>(null)
  const animRootOffsetRef = useRef<THREE.Vector3>(new THREE.Vector3())

  useEffect(() => {
    setSelectedAnimation(model.animations?.[0] ?? null)
    setAnimData(null)
    setAnimError(null)
    setAnimTime(0)
    setAnimPlaying(false)
    animRootOffsetRef.current.set(0, 0, 0)
  }, [model])

  useEffect(() => {
    animDataRef.current = animData
  }, [animData])
  useEffect(() => { animTimeRef.current = animTime }, [animTime])
  useEffect(() => { animPlayingRef.current = animPlaying }, [animPlaying])
  useEffect(() => { animSpeedRef.current = animSpeed }, [animSpeed])
  useEffect(() => {
    if (!animData) return
    const id = setInterval(() => { setAnimTime(animTimeRef.current) }, 100)
    return () => clearInterval(id)
  }, [animData])

  useEffect(() => {
    let cancelled = false
    if (!selectedAnimation) {
      setAnimData(null)
      setAnimError(null)
      setAnimMatchInfo("")
      animRootOffsetRef.current.set(0, 0, 0)
      return
    }
    setAnimError(null)
    const animFps = model.animationFrameRates?.[selectedAnimation.toLowerCase()] ?? 30
    loadAnimationByPath(selectedAnimation, animFps)
      .then((res) => {
        if (cancelled) return
        setAnimData(res.anim)
        setAnimTime(0)
        setAnimPlaying(true)
        animRootOffsetRef.current.copy(computeAnimationRootStartOffset(res.anim, model.nodes || []))
        const meshNames = new Set(model.meshes.map((m) => m.name.toLowerCase()))
        const nodeNames = new Set((model.nodes || []).map((n) => n.identifier.toLowerCase()))
        let meshMatches = 0
        let nodeMatches = 0
        for (const ch of res.anim.channels) {
          const k = ch.name.toLowerCase()
          if (meshNames.has(k)) meshMatches++
          if (nodeNames.has(k)) nodeMatches++
        }
        const meshInfo = model.meshes.map((m) => {
          const pal = m.nodeNames || []
          let hitA = 0
          let hitN = 0
          for (const nm of pal) {
            const k = nm.toLowerCase()
            if (res.anim.channels.some((c: any) => c.name.toLowerCase() === k)) hitA++
            if ((model.nodes || []).some((n: any) => n.identifier.toLowerCase() === k)) hitN++
          }
          const palSample = pal.slice(0, 3).join(",")
          return `${m.name}:${m.vtype}:pal=${pal.length}:hitA=${hitA}:hitN=${hitN}[${palSample}]`
        }).slice(0, 3).join(" | ")
        const chInfo = res.anim.channels.slice(0, 4).map((c) => c.name).join(", ")
        const nodesWithTr = (model.nodes || []).filter((n) => n.transform && n.transform.length === 16).length
        const m0 = model.meshes[0]
        const sk = model.meshes.find((m) => m.boneIndices && m.boneWeights)
        let skInfo = ""
        if (sk && sk.boneIndices && sk.boneWeights) {
          const uniq = new Set<number>()
          let nonRoot = 0
          const n = Math.min(sk.vertexCount, 2000)
          for (let i = 0; i < n; i++) {
            const a = sk.boneIndices[i*3]||0, b = sk.boneIndices[i*3+1]||0, c = sk.boneIndices[i*3+2]||0
            uniq.add(a); uniq.add(b); uniq.add(c)
            if (a!==0 || b!==0 || c!==0) nonRoot++
          }
          skInfo = `skin=yes uniqBones=${uniq.size} nonRootInFirst${n}=${nonRoot} nodesTr=${nodesWithTr}/${(model.nodes||[]).length} idx0=${sk.boneIndices?.[0]},${sk.boneIndices?.[1]},${sk.boneIndices?.[2]} w=${sk.boneWeights?.[0]?.toFixed(2)},${sk.boneWeights?.[1]?.toFixed(2)},${sk.boneWeights?.[2]?.toFixed(2)} idx500=${sk.boneIndices?.[1500]},${sk.boneIndices?.[1501]},${sk.boneIndices?.[1502]} w500=${sk.boneWeights?.[1500]?.toFixed(2)},${sk.boneWeights?.[1501]?.toFixed(2)},${sk.boneWeights?.[1502]?.toFixed(2)}`
        } else {
          skInfo = `skin=no bi=${m0?.boneIndices ? m0.boneIndices.length : "null"} bw=${m0?.boneWeights ? m0.boneWeights.length : "null"} vc=${m0?.vertexCount ?? 0}`
        }
        const interp = res.anim.channels.filter((c: any) => c.kind === "interpolated") as any[]
        let best: any = null
        let bestScore = -1
        const durS = Math.max(0.001, animationDuration(res.anim))
        const midFrame = durS * 0.5 * res.anim.frameRate
        for (const c of interp) {
          const p0 = sampleInterpolatedChannel(c, 0)
          const p1 = sampleInterpolatedChannel(c, midFrame)
          const score = Math.abs(p1.t[0]-p0.t[0]) + Math.abs(p1.t[1]-p0.t[1]) + Math.abs(p1.t[2]-p0.t[2])
            + Math.abs(p1.q[0]-p0.q[0]) + Math.abs(p1.q[1]-p0.q[1]) + Math.abs(p1.q[2]-p0.q[2]) + Math.abs(p1.q[3]-p0.q[3])
          if (score > bestScore) { bestScore = score; best = c }
        }
        const ch0: any = best || interp[0]
        let samp = ""
        const pick = (name: string) => interp.find((c:any)=>c.name.toLowerCase()===name.toLowerCase())
        const chShow: any = pick('Bip01 Spine') || pick('Bip01 Pelvis') || pick('biped Spine') || pick('biped Pelvis') || ch0
        if (chShow) {
          const p0 = sampleInterpolatedChannel(chShow, 0)
          const p1 = sampleInterpolatedChannel(chShow, midFrame)
          const qd = Math.abs(p1.q[0]-p0.q[0])+Math.abs(p1.q[1]-p0.q[1])+Math.abs(p1.q[2]-p0.q[2])+Math.abs(p1.q[3]-p0.q[3])
          const td = Math.abs(p1.t[0]-p0.t[0])+Math.abs(p1.t[1]-p0.t[1])+Math.abs(p1.t[2]-p0.t[2])
          samp = ` samp[${chShow.name}] qd=${qd.toFixed(4)} td=${td.toFixed(4)} p0=${p0.t.map((x: number) => x.toFixed(3)).join(",")} pMid=${p1.t.map((x: number) => x.toFixed(3)).join(",")} q0=${p0.q.map((x:number)=>x.toFixed(3)).join(",")} qMid=${p1.q.map((x:number)=>x.toFixed(3)).join(",")} k=${chShow.positions?.length || 0}/${chShow.rotations?.length || 0}/${chShow.scales?.length || 0}`
        }
        setAnimMatchInfo(`match mesh=${meshMatches} node=${nodeMatches} / channels=${res.anim.channels.length}; ${skInfo}; meshes=[${meshInfo}]; ch=[${chInfo}]${samp}`)
      })
      .catch((e) => {
        if (cancelled) return
        setAnimData(null)
        setAnimMatchInfo("")
        animRootOffsetRef.current.set(0, 0, 0)
        setAnimError(e instanceof Error ? e.message : String(e))
      })
    return () => { cancelled = true }
  }, [selectedAnimation, model])

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return
    setWebglError(null)

    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" })
    } catch (e) {
      setWebglError(`Не удалось создать WebGL-рендерер: ${e instanceof Error ? e.message : String(e)}`)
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
      ? model.materials.map((m) => createMaterial(m, renderer))
      : [new THREE.MeshStandardMaterial({ color: 0xbcc5d4, roughness: 0.82, metalness: 0.04, side: THREE.DoubleSide })]
    materialsRef.current = materials
    modelMaterialsRef.current = model.materials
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
      obj.name = mesh.name
      obj.userData.basePos = obj.position.clone()
      obj.userData.baseQuat = obj.quaternion.clone()
      obj.userData.baseScl = obj.scale.clone()
      obj.userData.basePositions = mesh.positions.slice()
      obj.userData.baseNormals = mesh.normals.slice()
      obj.userData.boneIndices = mesh.boneIndices
      obj.userData.boneWeights = mesh.boneWeights
      obj.userData.nodeNames = mesh.nodeNames
      geometries.push(geometry)
      group.add(obj)
    }
    scene.add(group)
    ;(window as any).__rev = { scene, group, materials, model, camera, controls, renderer }

    // Debug animation points (MVP): shows sampled channel translations over time.
    const animDebug = new THREE.Group()
    animDebug.name = "animDebug"
    scene.add(animDebug)
    animDebugRef.current = animDebug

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
    const renderFrame = (ts: number) => {
      raf = requestAnimationFrame(renderFrame)
      const anim = animDataRef.current
      if (anim && animPlayingRef.current) {
        const last = animLastTsRef.current ?? ts
        const dt = Math.min(0.05, Math.max(0, (ts - last) / 1000))
        animLastTsRef.current = ts
        const dur = Math.max(0.001, animationDuration(anim))
        const speed = animSpeedRef.current
        // animTime is in seconds; key times inside channels are frame indices (fps from .model XML).
        const advance = dt * speed
        let t = animTimeRef.current + advance
        if (t > dur) t = t % dur
        if (t < 0) t = dur + (t % dur)
        animTimeRef.current = t
        // don't call setState every frame; UI shows coarse value via slider when paused/dragging.
      } else {
        animLastTsRef.current = ts
      }

      // Apply animation
      const anim2 = animDataRef.current
      if (anim2) {
        const frameTime = animTimeRef.current * anim2.frameRate
        const poseByName = new Map<string, { t: [number, number, number]; q: [number, number, number, number]; s: [number, number, number] }>()
        for (const ch of anim2.channels) {
          if (ch.kind !== "interpolated") continue
          const k = ch.name.toLowerCase()
          // First channel wins on duplicate names, matching Moo::Animation's map.
          if (!poseByName.has(k)) poseByName.set(k, sampleInterpolatedChannel(ch, frameTime))
        }

        // Rigid apply by mesh name
        group.traverse((obj) => {
          if (!(obj as THREE.Mesh).isMesh) return
          const name = (obj.name || "").toLowerCase()
          if (!name) return
          const pose = poseByName.get(name)
          if (!pose) return
          obj.position.set(pose.t[0], pose.t[1], pose.t[2])
          obj.quaternion.set(pose.q[0], pose.q[1], pose.q[2], pose.q[3])
          obj.scale.set(pose.s[0], pose.s[1], pose.s[2])
        })

        // CPU skinning MVP: hierarchy of bind-local transforms + sampled pose channels.
        const nodes = model.nodes || []
        const nodeNames = nodes.map((n) => n.identifier.toLowerCase())
        const nodeIndexByName = new Map<string, number>()
        nodeNames.forEach((nm, i) => { if (!nodeIndexByName.has(nm)) nodeIndexByName.set(nm, i) })

        // Bind pose fallback: sample animation at t=0 when visual node transforms are missing.
        const bindPoseByName = new Map<string, { t: [number, number, number]; q: [number, number, number, number]; s: [number, number, number] }>()
        for (const ch of anim2.channels) {
          if (ch.kind !== "interpolated") continue
          const k = ch.name.toLowerCase()
          if (bindPoseByName.has(k)) continue
          const t0 = (ch.scales[0]?.t ?? ch.positions[0]?.t ?? ch.rotations[0]?.t ?? 0)
          bindPoseByName.set(k, sampleInterpolatedChannel(ch as any, t0))
        }
        // Only exact node names: BlendBone nodes in BigWorld .visual are helper leaf nodes
        // that are animated implicitly via their parent bone and must not inherit the
        // base bone's local channel.
        const getPose = (name: string) => poseByName.get(name.toLowerCase())
        const getBindPose = (name: string) => bindPoseByName.get(name.toLowerCase())

        const safeQuat = (q: [number, number, number, number]) => {
          const qq = new THREE.Quaternion(q[0], q[1], q[2], q[3])
          if (!Number.isFinite(qq.x) || !Number.isFinite(qq.y) || !Number.isFinite(qq.z) || !Number.isFinite(qq.w) || qq.lengthSq() < 1e-10) return new THREE.Quaternion(0,0,0,1)
          qq.normalize()
          return qq
        }
        const safeVec3 = (v: [number, number, number], d: number) => new THREE.Vector3(
          Number.isFinite(v[0]) ? v[0] : d,
          Number.isFinite(v[1]) ? v[1] : d,
          Number.isFinite(v[2]) ? v[2] : d,
        )
        const localBind: THREE.Matrix4[] = nodes.map((n) => {
          const m = new THREE.Matrix4()
          if (n.transform && n.transform.length === 16) {
            const t = n.transform
            if (t.every((x) => Number.isFinite(x))) {
              m.set(
                t[0], t[1], t[2], t[3],
                t[4], t[5], t[6], t[7],
                t[8], t[9], t[10], t[11],
                t[12], t[13], t[14], t[15],
              )
            }
            const e = m.elements
            const tx = e[12], ty = e[13], tz = e[14]
            if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz) || Math.abs(tx) > 1e6 || Math.abs(ty) > 1e6 || Math.abs(tz) > 1e6) {
              m.identity()
            }
          } else {
            const pz = getBindPose(n.identifier)
            if (pz) {
              const pos = safeVec3(pz.t, 0)
              const quat = safeQuat(pz.q)
              const scl = safeVec3(pz.s, 1)
              m.compose(pos, quat, scl)
            }
          }
          return m
        })
        const parentIndex = nodes.map((n) => n.parent ? (nodeIndexByName.get(n.parent.toLowerCase()) ?? -1) : -1)

        const localAnim: THREE.Matrix4[] = nodes.map(() => new THREE.Matrix4())
        for (let i = 0; i < nodes.length; i++) {
          const pz = getPose(nodeNames[i])
          if (!pz) { localAnim[i].copy(localBind[i]); continue }
          const pos = safeVec3(pz.t, 0)
          const quat = safeQuat(pz.q)
          const scl = safeVec3(pz.s, 1)
          localAnim[i].compose(pos, quat, scl)
        }
        // Root-motion clips store the skeleton root channel in model/scene space.
        // Usually the root sits directly under an identity "Scene Root", so local
        // and scene space coincide. But some rigs (e.g. 20512) put the root under a
        // static scaled helper parent ("HP_root" with scale ~0.0164 and "biped"
        // bind-local scale ~61.14). Compose that topmost animated node's channel as
        // a scene-space pose by converting it into its parent's local space first.
        const isSceneRootNode = (i: number) => nodeNames[i] === "scene root"
        const hasPose = nodes.map((_, i) => !!getPose(nodeNames[i]))
        const depth = new Int32Array(nodes.length)
        for (let i = 0; i < nodes.length; i++) {
          if (parentIndex[i] >= 0) depth[i] = depth[parentIndex[i]] + 1
        }
        const matricesClose = (a: THREE.Matrix4, b: THREE.Matrix4) => {
          const ae = a.elements
          const be = b.elements
          for (let k = 0; k < 16; k++) {
            const scale = Math.max(1, Math.abs(be[k]))
            if (Math.abs(ae[k] - be[k]) > 1e-3 * scale) return false
          }
          return true
        }
        const hasAnimatedNonSceneAncestor = new Uint8Array(nodes.length)
        const topAnimated: number[] = []
        for (let i = 0; i < nodes.length; i++) {
          const p = parentIndex[i]
          if (p >= 0) {
            const anc = hasAnimatedNonSceneAncestor[p] !== 0 || (!isSceneRootNode(p) && hasPose[p])
            hasAnimatedNonSceneAncestor[i] = anc ? 1 : 0
          }
          if (hasPose[i] && !isSceneRootNode(i) && !hasAnimatedNonSceneAncestor[i]) {
            topAnimated.push(i)
          }
        }
        // Scene-space root handling applies only to a single root bone near the
        // top of the hierarchy whose channel pose is not just the bind-local pose.
        // Deep local bone tracks (10268) and sparse multi-bone face/hair clips are
        // authored in parent-local space and must be left untouched.
        const topWorldPose = new Uint8Array(nodes.length)
        if (topAnimated.length === 1) {
          const i = topAnimated[0]
          if (depth[i] <= 2 && !matricesClose(localAnim[i], localBind[i])) {
            topWorldPose[i] = 1
          }
        }
        const worldAnim: THREE.Matrix4[] = nodes.map(() => new THREE.Matrix4())
        const invParent = new THREE.Matrix4()
        for (let i = 0; i < nodes.length; i++) {
          const p = parentIndex[i]
          if (p >= 0) {
            if (topWorldPose[i]) {
              invParent.copy(worldAnim[p]).invert()
              const ie = invParent.elements
              if (ie.some((x) => !Number.isFinite(x))) invParent.identity()
              localAnim[i].premultiply(invParent)
            }
            worldAnim[i].multiplyMatrices(worldAnim[p], localAnim[i])
          } else {
            worldAnim[i].copy(localAnim[i])
          }
        }
        const skinByNodeName = new Map<string, THREE.Matrix4>()
        for (let i = 0; i < nodes.length; i++) {
          // Palette entries are BlendBone helper nodes. Their bind-local transform
          // already maps mesh bind space into the parent bone's local space (it is
          // not necessarily inverse(parent world bind); e.g. 21001 stores a
          // non-identity helper bind transform). The skinning matrix is therefore
          // the helper node's animated world matrix itself, with no extra inverse
          // bind applied.
          const m = worldAnim[i].clone()
          const e = m.elements
          let bad = false
          for (let k = 0; k < 16; k++) { if (!Number.isFinite(e[k])) { bad = true; break } }
          if (bad) m.identity()
          skinByNodeName.set(nodeNames[i], m)
        }

        const hasBones = skinByNodeName.size > 0
        if (hasBones) {
          const v = new THREE.Vector3()
          const nrm = new THREE.Vector3()
          const outV = new THREE.Vector3()
          const outN = new THREE.Vector3()
          const tmpV = new THREE.Vector3()
          const tmpN = new THREE.Vector3()
          group.traverse((obj) => {
            const meshObj = obj as THREE.Mesh
            if (!meshObj.isMesh) return
            const bi = meshObj.userData.boneIndices as Uint16Array | undefined
            const bw = meshObj.userData.boneWeights as Float32Array | undefined
            const basePos = meshObj.userData.basePositions as Float32Array | undefined
            const baseNorm = meshObj.userData.baseNormals as Float32Array | undefined
            if (!bi || !bw || !basePos || !baseNorm) return
            // Palette: renderSet node list for this mesh, fallback to global visual node list
            const paletteNames = (meshObj.userData.nodeNames as string[] | undefined) ?? nodeNames
            const palette = paletteNames.map((nm) => {
              const k = nm.toLowerCase()
              return skinByNodeName.get(k) || new THREE.Matrix4()
            })
            const geom = meshObj.geometry
            const posAttr = geom.getAttribute("position") as THREE.BufferAttribute
            const normAttr = geom.getAttribute("normal") as THREE.BufferAttribute
            const posArr = posAttr.array as Float32Array
            const normArr = normAttr.array as Float32Array
            const vcount = Math.min(posArr.length / 3, basePos.length / 3)
            for (let i = 0; i < vcount; i++) {
              const i3 = i * 3
              const i0 = bi[i3] ?? 0
              const i1 = bi[i3 + 1] ?? 0
              const i2 = bi[i3 + 2] ?? 0
              const w0 = bw[i3] ?? 1
              const w1 = bw[i3 + 1] ?? 0
              const w2 = bw[i3 + 2] ?? 0
              const ws = w0 + w1 + w2
              const ww0 = ws > 1e-6 ? w0 / ws : 1
              const ww1 = ws > 1e-6 ? w1 / ws : 0
              const ww2 = ws > 1e-6 ? w2 / ws : 0
              v.set(basePos[i3], basePos[i3 + 1], basePos[i3 + 2])
              nrm.set(baseNorm[i3], baseNorm[i3 + 1], baseNorm[i3 + 2])
              outV.set(0, 0, 0); outN.set(0, 0, 0)
              const apply = (idx: number, w: number) => {
                if (w <= 0) return
                const m = palette[idx] || palette[0] || skinByNodeName.get(nodeNames[0]) || new THREE.Matrix4()
                tmpV.copy(v).applyMatrix4(m)
                outV.addScaledVector(tmpV, w)
                tmpN.copy(nrm).transformDirection(m)
                outN.addScaledVector(tmpN, w)
              }
              apply(i0, ww0); apply(i1, ww1); apply(i2, ww2)
              if (outN.lengthSq() > 1e-8) outN.normalize(); else outN.copy(nrm)
              if (!Number.isFinite(outV.x) || !Number.isFinite(outV.y) || !Number.isFinite(outV.z) ||
                  !Number.isFinite(outN.x) || !Number.isFinite(outN.y) || !Number.isFinite(outN.z)) {
                posArr[i3] = basePos[i3]; posArr[i3 + 1] = basePos[i3 + 1]; posArr[i3 + 2] = basePos[i3 + 2]
                normArr[i3] = baseNorm[i3]; normArr[i3 + 1] = baseNorm[i3 + 1]; normArr[i3 + 2] = baseNorm[i3 + 2]
              } else {
                posArr[i3] = outV.x; posArr[i3 + 1] = outV.y; posArr[i3 + 2] = outV.z
                normArr[i3] = outN.x; normArr[i3 + 1] = outN.y; normArr[i3 + 2] = outN.z
              }
            }
            posAttr.needsUpdate = true
            normAttr.needsUpdate = true
            geom.computeBoundingSphere()
          })
        }
      }

      // Keep the animated model centered horizontally when a clip stores its root
      // in scene/world coordinates (e.g. story actions) instead of model-local space.
      const rootOffset = animRootOffsetRef.current
      group.position.set(-rootOffset.x, 0, -rootOffset.z)

      // Debug points disabled (were confusing overlay). Keep ref for future skeleton debug.
      const dbg = animDebugRef.current
      if (dbg) dbg.visible = false

      controls.update()
      renderer.render(scene, camera)
    }
    raf = requestAnimationFrame(renderFrame)

    const handle: ViewerHandle = {
      resetCamera: () => {
        camera.position.copy(initialPosition)
        controls.target.copy(center)
        controls.update()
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

  function toggleTextures() {
    const next = !showTextures
    setShowTextures(next)
    const materials = materialsRef.current
    const src = modelMaterialsRef.current
    for (let i = 0; i < materials.length; i++) {
      const mat = materials[i]
      const m = src[i]
      if (!m) continue
      if (next) {
        if (m.diffuse) {
          const saved = (mat.userData.__map as THREE.Texture | undefined) ?? mat.map
          if (saved) { mat.map = saved; mat.color.setRGB(1,1,1); }
        } else {
          mat.color.setRGB(m.color[0], m.color[1], m.color[2], THREE.SRGBColorSpace)
        }
      } else {
        if (mat.map) {
          mat.userData.__map = mat.map
          mat.map = null
        }
        mat.color.setRGB(m.color[0], m.color[1], m.color[2], THREE.SRGBColorSpace)
      }
      mat.needsUpdate = true
    }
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

          {model.animations && model.animations.length > 0 && (
            <div className="absolute left-3 bottom-10 max-h-[45%] w-[340px] overflow-auto rounded-md border border-white/10 bg-black/55 p-2 text-[11px] text-slate-200 backdrop-blur-sm">
              <div className="mb-1 font-medium text-slate-300">Анимации ({model.animations.length})</div>
              <div className="space-y-0.5 max-h-32 overflow-auto">
                {model.animations.map((a) => {
                  const label = a.split('/').pop() || a
                  const selected = selectedAnimation === a
                  return (
                    <button
                      key={a}
                      type="button"
                      className={`block w-full truncate rounded px-1.5 py-1 text-left ${selected ? 'bg-sky-500/30 text-sky-100' : 'hover:bg-white/10 text-slate-300'}`}
                      title={a}
                      onClick={() => { setSelectedAnimation(a); }}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
              {animError && <div className="mt-2 text-amber-300">Ошибка разбора: {animError}</div>}
              {animData && (
                <div className="mt-2 space-y-1 border-t border-white/10 pt-2">
                  <div className="text-slate-300">{animData.name || '(без имени)'} · {animData.channels.length} каналов · {animData.frameCount.toFixed(0)} кадров · {animData.frameRate} fps</div>
                  <div className="text-slate-400">motion: {animData.motionCount} · duration: {animationDuration(animData).toFixed(2)} с</div>
                  {animData.warnings.length > 0 && <div className="text-amber-300/90">{animData.warnings[0]}</div>}
                  <div className="flex items-center gap-2">
                    <button type="button" className="rounded border border-white/15 px-2 py-0.5 hover:bg-white/10" onClick={() => setAnimPlaying((v) => !v)}>{animPlaying ? 'Пауза' : 'Играть'}</button>
                    <input type="range" min={0} max={Math.max(0.001, animationDuration(animData))} step={0.001} value={animTime} onChange={(e) => { const v = Number(e.target.value); setAnimTime(v); animTimeRef.current = v; }} className="w-full" />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-slate-400 whitespace-nowrap">Скорость {animSpeed.toFixed(2)}x</span>
                    <input type="range" min={0.05} max={3} step={0.05} value={animSpeed} onChange={(e) => setAnimSpeed(Number(e.target.value))} className="w-full" />
                    <button type="button" className="rounded border border-white/15 px-2 py-0.5 hover:bg-white/10" onClick={() => setAnimSpeed(1)}>1x</button>
                  </div>
                  {animMatchInfo && <div className="text-[10px] text-slate-400">{animMatchInfo}</div>}
                  <div className="text-[10px] text-slate-400">Парсинг/сэмплинг каналов (type 1/3/4/2004/2005), CPU-скиннинг вершин (3 влияния) и rigid apply по имени mesh/node. Для клипов с мировыми координатами корня модель горизонтально центрируется по старту клипа (Y и движение корня сохраняются).</div>
                </div>
              )}
            </div>
          )}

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
                showTextures
                  ? "border-emerald-400/60 bg-emerald-500/25 text-emerald-100"
                  : "border-white/15 bg-black/50 text-slate-200 hover:bg-black/70"
              }`}
              onClick={toggleTextures}
            >
              Текстуры
            </button>
          </div>
          <div className="pointer-events-none absolute bottom-2 left-3 text-[11px] text-slate-400/80">
            ЛКМ — вращение · ПКМ — панорама · колесо — зум
          </div>
        </>
      )}
    </div>
  )
}

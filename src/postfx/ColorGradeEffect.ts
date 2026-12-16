import * as THREE from 'three';
import type { EffectDefinition } from '../shaders/ShaderLibrary';
import { type ShaderNode, tsl } from '../shaders/tsl';
import { DISPLAY_GAMMA, LUMA, WB_MATRICES } from './grade';

const { clamp, dot, float, max, min, mix, pow, select, smoothstep, vec2, vec3, vec4 } = tsl;

/** 內建的名稱（只有基本調色時；用到更多功能時是 postfx.colorGrade.<旗標>） */
const BASE_NAME = 'postfx.colorGrade';

/** 還沒載入 LUT 時用的 2×2×2 單位 LUT（著色器的 3D 貼圖一定要有東西） */
let blankLut: THREE.Data3DTexture | null = null;
function identityLutTexture(): THREE.Data3DTexture {
  if (blankLut) return blankLut;
  const data = new Uint8Array(2 * 2 * 2 * 4);
  let i = 0;
  for (let b = 0; b < 2; b++)
    for (let g = 0; g < 2; g++)
      for (let r = 0; r < 2; r++) {
        data[i++] = r * 255;
        data[i++] = g * 255;
        data[i++] = b * 255;
        data[i++] = 255;
      }
  blankLut = new THREE.Data3DTexture(data, 2, 2, 2);
  blankLut.magFilter = blankLut.minFilter = THREE.LinearFilter;
  blankLut.wrapS = blankLut.wrapT = blankLut.wrapR = THREE.ClampToEdgeWrapping;
  blankLut.needsUpdate = true;
  return blankLut;
}

/** 3×3 矩陣（一列一列）乘向量 */
const mat3Mul = (m: readonly (readonly number[])[], v: ShaderNode) =>
  vec3(dot(v, vec3(...m[0])), dot(v, vec3(...m[1])), dot(v, vec3(...m[2])));

/**
 * 調色 + LUT + 暗角（合併成一個效果），放在色調映射之後，作用在最終顯示的顏色上。
 *
 * features 是用到哪些部分的旗標（見 grade.ts 的 gradeFeatures）：
 *   w 白平衡、l 陰影／中間調／亮部、s 分離色調、h 色相與自然飽和度、t LUT
 * 沒用到的部分不放進著色器（每一種組合是不同的效果，名稱 postfx.colorGrade.<旗標>）。
 * 參數由 postfx.settings.color、lut、vignette 控制（每幀寫進 uniform）。
 * @param features 旗標（空字串：只有基本調色與暗角，就是 ColorGradeEffect）
 */
export function colorGradeEffect(features = ''): EffectDefinition {
  const has = (f: string) => features.includes(f);
  const uniforms: EffectDefinition['uniforms'] = {
    gradeEnabled: true,
    brightness: 0,
    contrast: 1,
    saturation: 1,
    tint: new THREE.Color(1, 1, 1),
    vignetteEnabled: true,
    vignetteOffset: 1,
    vignetteDarkness: 1,
  };
  if (has('w')) uniforms.wb = new THREE.Vector3(1, 1, 1);
  if (has('l')) {
    uniforms.lift = new THREE.Vector3(0, 0, 0);
    uniforms.gamma = new THREE.Vector3(1, 1, 1);
    uniforms.gain = new THREE.Vector3(1, 1, 1);
  }
  if (has('s')) {
    uniforms.shadowTint = new THREE.Vector3(1, 1, 1);
    uniforms.highlightTint = new THREE.Vector3(1, 1, 1);
    uniforms.splitBalance = 0;
  }
  if (has('h')) {
    uniforms.hueCos = 1;
    uniforms.hueSin = 0;
    uniforms.vibrance = 0;
  }
  if (has('t')) {
    uniforms.lut = identityLutTexture();
    uniforms.lutSize = 2;
    uniforms.lutIntensity = 1;
  }
  return {
    name: features ? `${BASE_NAME}.${features}` : BASE_NAME,
    uniforms,
    color: (c) => {
      const u = c.uniforms;
      let graded: ShaderNode = c.color.rgb;
      // 白平衡：轉回線性 → LMS 乘上係數 → 轉回畫面上的顏色
      if (has('w')) {
        const lin = pow(max(graded, 0), DISPLAY_GAMMA);
        const lms = mat3Mul(WB_MATRICES.LIN_2_LMS, lin).mul(u.wb);
        graded = pow(max(mat3Mul(WB_MATRICES.LMS_2_LIN, lms), 0), 1 / DISPLAY_GAMMA);
      }
      // 調色：亮度 → 對比 → 飽和度 → 色調
      graded = graded.add(u.brightness);
      graded = graded.sub(0.5).mul(u.contrast).add(0.5);
      const luma = dot(graded, vec3(...LUMA));
      graded = mix(vec3(luma), graded, u.saturation).mul(u.tint);
      // 陰影／中間調／亮部
      if (has('l')) {
        graded = u.gain.mul(graded.add(u.lift.mul(float(1).sub(graded))));
        graded = pow(max(graded, 0), vec3(1).div(u.gamma));
      }
      // 分離色調：暗部、亮部各自乘上一個顏色
      if (has('s')) {
        const k = smoothstep(0, 1, dot(graded, vec3(...LUMA)).add(u.splitBalance.mul(0.5)));
        graded = graded.mul(mix(u.shadowTint, u.highlightTint, k));
      }
      // 色相旋轉（繞灰色軸）、自然飽和度
      if (has('h')) {
        const k = vec3(1 / Math.sqrt(3));
        graded = graded
          .mul(u.hueCos)
          .add(tsl.cross(k, graded).mul(u.hueSin))
          .add(k.mul(dot(k, graded)).mul(float(1).sub(u.hueCos)));
        const sat = max(max(graded.r, graded.g), graded.b).sub(min(min(graded.r, graded.g), graded.b));
        const l2 = dot(graded, vec3(...LUMA));
        graded = mix(vec3(l2), graded, float(1).add(u.vibrance.mul(float(1).sub(sat))));
      }
      let rgb = select(u.gradeEnabled.greaterThan(0.5), graded, c.color.rgb);
      // LUT：取樣點往內縮半格（從邊緣那一格的中心開始）
      if (has('t')) {
        const cl = clamp(rgb, 0, 1);
        const n = u.lutSize;
        const uvw = vec3(float(0.5).div(n)).add(cl.mul(float(1).sub(float(1).div(n))));
        rgb = mix(cl, u.lut.sample(uvw).rgb, u.lutIntensity);
      }
      // 暗角：離中心越遠越接近 (1 - darkness)
      const d = c.uv.sub(vec2(0.5)).mul(u.vignetteOffset);
      const vignetted = mix(rgb, vec3(float(1).sub(u.vignetteDarkness)), dot(d, d));
      rgb = select(u.vignetteEnabled.greaterThan(0.5), vignetted, rgb);
      return vec4(clamp(rgb, 0, 1), c.color.a);
    },
  };
}

/**
 * 調色 + 暗角（合併成一個效果），放在色調映射之後，作用在最終顯示的顏色上。
 *
 * 和自訂效果一樣是 ShaderLibrary 的全螢幕效果（後製外掛建立時註冊，名稱 postfx.colorGrade），
 * 也可以在執行中用 shaders.update('postfx.colorGrade', { color }) 修改。
 * 參數由 postfx.settings.color、postfx.settings.vignette 控制（每幀寫進 uniform）。
 * 用到白平衡、陰影／中間調／亮部、分離色調、色相、LUT 時，改用 colorGradeEffect(旗標) 建立的效果。
 */
export const ColorGradeEffect: EffectDefinition = colorGradeEffect('');

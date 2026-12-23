# @engine/ragdoll 的範例

## Ragdoll
布娃娃元件：放在有骨架模型的實體上。`active = true` 時骨頭由物理控制（倒下），改回 `false` 花 `blend` 秒混回動畫。點畫面切換。

```ts
spawn.camera(world, { position: [0, 2, 5], target: [0, 0.8, 0] });
spawn.defaultLights(world);
const floor = spawn.mesh(world, { geometry: { box: [10, 0.2, 10] }, material: '#555555', position: [0, -0.1, 0] });
world.add(floor, Collider, { halfExtents: { x: 5, y: 0.1, z: 5 } });

// 火柴人：每根骨頭掛一個方塊（遊戲裡用 Model 載入有骨架的 .glb）
const man = new THREE.Group();
const bones: Record<string, THREE.Bone> = {};
const add = (name: string, parent: string, at: [number, number, number], size: [number, number, number], center: [number, number, number]) => {
  const bone = new THREE.Bone();
  bone.name = name;
  bone.position.set(...at);
  const skin = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshStandardMaterial({ color: '#ffa94f' }));
  skin.position.set(...center);
  bone.add(skin);
  (bones[parent] ?? man).add(bone);
  bones[name] = bone;
};
add('Hips', '', [0, 1, 0], [0.3, 0.16, 0.18], [0, 0, 0]);
add('Spine', 'Hips', [0, 0.1, 0], [0.3, 0.4, 0.18], [0, 0.22, 0]);
add('Head', 'Spine', [0, 0.5, 0], [0.2, 0.24, 0.2], [0, 0.12, 0]);
for (const [side, k] of [['Left', 1], ['Right', -1]] as const) {
  add(`${side}Arm`, 'Spine', [0.2 * k, 0.38, 0], [0.26, 0.09, 0.09], [0.13 * k, 0, 0]);
  add(`${side}ForeArm`, `${side}Arm`, [0.28 * k, 0, 0], [0.24, 0.08, 0.08], [0.12 * k, 0, 0]);
  add(`${side}Hand`, `${side}ForeArm`, [0.25 * k, 0, 0], [0.1, 0.05, 0.08], [0.05 * k, 0, 0]);
  add(`${side}UpLeg`, 'Hips', [0.1 * k, -0.06, 0], [0.13, 0.4, 0.13], [0, -0.21, 0]);
  add(`${side}Leg`, `${side}UpLeg`, [0, -0.43, 0], [0.11, 0.4, 0.11], [0, -0.21, 0]);
  add(`${side}Foot`, `${side}Leg`, [0, -0.43, 0], [0.1, 0.06, 0.24], [0, 0, 0.06]);
}

registerRagdollFile('man.ragdoll.json', autoRagdoll(man).file!);
const e = world.spawn(Transform, SceneObject.with({ object: man }), Ragdoll.with({ src: 'man.ragdoll.json' }));
addEventListener('pointerdown', () => {
  const r = world.require(e, Ragdoll);
  r.active = !r.active;
  if (r.active) ragdolls.applyImpulse(e, { x: 60, y: 40, z: -80 });
});
engine.start();
```

## Ragdolls
所有的布娃娃（`ragdollPlugin.ragdolls`）：`applyImpulse` 推整個人或某一根骨頭，`partsOf` 取得每一段的實體。每秒推一下頭。

```ts
spawn.camera(world, { position: [0, 2, 5], target: [0, 0.8, 0] });
spawn.defaultLights(world);
const floor = spawn.mesh(world, { geometry: { box: [10, 0.2, 10] }, material: '#555555', position: [0, -0.1, 0] });
world.add(floor, Collider, { halfExtents: { x: 5, y: 0.1, z: 5 } });

// 火柴人：每根骨頭掛一個方塊（遊戲裡用 Model 載入有骨架的 .glb）
const man = new THREE.Group();
const bones: Record<string, THREE.Bone> = {};
const add = (name: string, parent: string, at: [number, number, number], size: [number, number, number], center: [number, number, number]) => {
  const bone = new THREE.Bone();
  bone.name = name;
  bone.position.set(...at);
  const skin = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshStandardMaterial({ color: '#ffa94f' }));
  skin.position.set(...center);
  bone.add(skin);
  (bones[parent] ?? man).add(bone);
  bones[name] = bone;
};
add('Hips', '', [0, 1, 0], [0.3, 0.16, 0.18], [0, 0, 0]);
add('Spine', 'Hips', [0, 0.1, 0], [0.3, 0.4, 0.18], [0, 0.22, 0]);
add('Head', 'Spine', [0, 0.5, 0], [0.2, 0.24, 0.2], [0, 0.12, 0]);
for (const [side, k] of [['Left', 1], ['Right', -1]] as const) {
  add(`${side}Arm`, 'Spine', [0.2 * k, 0.38, 0], [0.26, 0.09, 0.09], [0.13 * k, 0, 0]);
  add(`${side}ForeArm`, `${side}Arm`, [0.28 * k, 0, 0], [0.24, 0.08, 0.08], [0.12 * k, 0, 0]);
  add(`${side}Hand`, `${side}ForeArm`, [0.25 * k, 0, 0], [0.1, 0.05, 0.08], [0.05 * k, 0, 0]);
  add(`${side}UpLeg`, 'Hips', [0.1 * k, -0.06, 0], [0.13, 0.4, 0.13], [0, -0.21, 0]);
  add(`${side}Leg`, `${side}UpLeg`, [0, -0.43, 0], [0.11, 0.4, 0.11], [0, -0.21, 0]);
  add(`${side}Foot`, `${side}Leg`, [0, -0.43, 0], [0.1, 0.06, 0.24], [0, 0, 0.06]);
}

registerRagdollFile('man.ragdoll.json', autoRagdoll(man).file!);
const e = world.spawn(Transform, SceneObject.with({ object: man }), Ragdoll.with({ src: 'man.ragdoll.json', active: true }));
engine.timers.every(1, () => {
  ragdolls.applyImpulse(e, { x: 0, y: 30, z: 0 }, 'Head');
  console.log('段數：', ragdolls.partsOf(e).size);
});
engine.start();
```

## RagdollPlugin
布娃娃外掛：放在物理之後。`engine.use(new RagdollPlugin())`，常用的物件是它的 `ragdolls`。

```ts
const plugin = new RagdollPlugin();
console.log('外掛：', plugin.name, '，要先有：', plugin.dependencies);
console.log('手冊的引擎已經裝了，倒下的角色：', world.query([Ragdoll]).entities.length);
```

## autoRagdoll
從骨架自動產生布娃娃設定（依骨頭名稱找出頭、身體、手、腳；支援 Mixamo、VRM、Blender、Unreal 的命名）。看不懂時 `file` 是 null，`missing` 說缺什麼。平常在物理編輯器按「自動產生」。

```ts
// 火柴人：每根骨頭掛一個方塊（遊戲裡用 Model 載入有骨架的 .glb）
const man = new THREE.Group();
const bones: Record<string, THREE.Bone> = {};
const add = (name: string, parent: string, at: [number, number, number], size: [number, number, number], center: [number, number, number]) => {
  const bone = new THREE.Bone();
  bone.name = name;
  bone.position.set(...at);
  const skin = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshStandardMaterial({ color: '#ffa94f' }));
  skin.position.set(...center);
  bone.add(skin);
  (bones[parent] ?? man).add(bone);
  bones[name] = bone;
};
add('Hips', '', [0, 1, 0], [0.3, 0.16, 0.18], [0, 0, 0]);
add('Spine', 'Hips', [0, 0.1, 0], [0.3, 0.4, 0.18], [0, 0.22, 0]);
add('Head', 'Spine', [0, 0.5, 0], [0.2, 0.24, 0.2], [0, 0.12, 0]);
for (const [side, k] of [['Left', 1], ['Right', -1]] as const) {
  add(`${side}Arm`, 'Spine', [0.2 * k, 0.38, 0], [0.26, 0.09, 0.09], [0.13 * k, 0, 0]);
  add(`${side}ForeArm`, `${side}Arm`, [0.28 * k, 0, 0], [0.24, 0.08, 0.08], [0.12 * k, 0, 0]);
  add(`${side}Hand`, `${side}ForeArm`, [0.25 * k, 0, 0], [0.1, 0.05, 0.08], [0.05 * k, 0, 0]);
  add(`${side}UpLeg`, 'Hips', [0.1 * k, -0.06, 0], [0.13, 0.4, 0.13], [0, -0.21, 0]);
  add(`${side}Leg`, `${side}UpLeg`, [0, -0.43, 0], [0.11, 0.4, 0.11], [0, -0.21, 0]);
  add(`${side}Foot`, `${side}Leg`, [0, -0.43, 0], [0.1, 0.06, 0.24], [0, 0, 0.06]);
}

const { file, missing } = autoRagdoll(man, { totalMass: 60 });
console.log('缺少：', missing);
for (const b of file?.bones ?? []) console.log(b.bone, b.shape, b.joint?.type ?? '（根）');
```

## AutoRagdollResult
`autoRagdoll` 的結果：設定（做不出來時 null）與找不到的部位。

```ts
const result: AutoRagdollResult = autoRagdoll(new THREE.Group());
console.log('沒有骨頭：', result.file, '，缺少：', result.missing.join('、'));
```

## registerRagdollFile
用程式提供布娃娃設定，代替下載檔案：`Ragdoll.src` 寫同一個名稱。

```ts
const file: RagdollFile = { format: 'hero-ragdoll', version: 1, totalMass: 70, bones: [{ bone: 'Hips', rest: [0, 0, 0, 1], shape: 'box', size: [0.3, 0.2, 0.2], mass: 1 }] };
registerRagdollFile('one.ragdoll.json', file);
console.log('骨頭：', (await loadRagdollFile('one.ragdoll.json')).bones.length);
```

## loadRagdollFile
下載並檢查布娃娃設定檔（同一個網址只下載一次）。第一次倒下之前先載入，就不會慢一拍。這裡用 Blob 網址代替 `public/physics/ragdolls/` 裡的檔案。

```ts
const json = JSON.stringify({ format: 'hero-ragdoll', version: 1, totalMass: 70, bones: [{ bone: 'Hips', rest: [0, 0, 0, 1], shape: 'box', size: [0.3, 0.2, 0.2], mass: 1 }] });
const file = await loadRagdollFile(URL.createObjectURL(new Blob([json], { type: 'application/json' })));
console.log('總重', file.totalMass, '公斤，', file.bones.length, '段');
```

## RagdollPart
標在布娃娃每一段的實體上：`owner` 是角色、`bone` 是骨頭。射線、碰撞事件碰到布娃娃時，用它找回是誰。

```ts
spawn.camera(world, { position: [0, 2, 5], target: [0, 0.8, 0] });
spawn.defaultLights(world);
const floor = spawn.mesh(world, { geometry: { box: [10, 0.2, 10] }, material: '#555555', position: [0, -0.1, 0] });
world.add(floor, Collider, { halfExtents: { x: 5, y: 0.1, z: 5 } });

// 火柴人：每根骨頭掛一個方塊（遊戲裡用 Model 載入有骨架的 .glb）
const man = new THREE.Group();
const bones: Record<string, THREE.Bone> = {};
const add = (name: string, parent: string, at: [number, number, number], size: [number, number, number], center: [number, number, number]) => {
  const bone = new THREE.Bone();
  bone.name = name;
  bone.position.set(...at);
  const skin = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshStandardMaterial({ color: '#ffa94f' }));
  skin.position.set(...center);
  bone.add(skin);
  (bones[parent] ?? man).add(bone);
  bones[name] = bone;
};
add('Hips', '', [0, 1, 0], [0.3, 0.16, 0.18], [0, 0, 0]);
add('Spine', 'Hips', [0, 0.1, 0], [0.3, 0.4, 0.18], [0, 0.22, 0]);
add('Head', 'Spine', [0, 0.5, 0], [0.2, 0.24, 0.2], [0, 0.12, 0]);
for (const [side, k] of [['Left', 1], ['Right', -1]] as const) {
  add(`${side}Arm`, 'Spine', [0.2 * k, 0.38, 0], [0.26, 0.09, 0.09], [0.13 * k, 0, 0]);
  add(`${side}ForeArm`, `${side}Arm`, [0.28 * k, 0, 0], [0.24, 0.08, 0.08], [0.12 * k, 0, 0]);
  add(`${side}Hand`, `${side}ForeArm`, [0.25 * k, 0, 0], [0.1, 0.05, 0.08], [0.05 * k, 0, 0]);
  add(`${side}UpLeg`, 'Hips', [0.1 * k, -0.06, 0], [0.13, 0.4, 0.13], [0, -0.21, 0]);
  add(`${side}Leg`, `${side}UpLeg`, [0, -0.43, 0], [0.11, 0.4, 0.11], [0, -0.21, 0]);
  add(`${side}Foot`, `${side}Leg`, [0, -0.43, 0], [0.1, 0.06, 0.24], [0, 0, 0.06]);
}

registerRagdollFile('man.ragdoll.json', autoRagdoll(man).file!);
const e = world.spawn(Transform, SceneObject.with({ object: man }), Ragdoll.with({ src: 'man.ragdoll.json', active: true }));
engine.timers.after(1.5, () => {
  const near = physics.overlapSphere({ x: 0, y: 0, z: 0 }, 3);
  const parts = near.map((x) => world.get(x, RagdollPart)).filter((p) => p?.owner === e);
  console.log('附近的部位：', [...new Set(parts.map((p) => p!.bone))].join('、'));
});
engine.start();
```

## RagdollPartData
RagdollPart 的資料：屬於哪個角色、哪一根骨頭。

```ts
const part: RagdollPartData = { owner: world.spawn(Transform), bone: 'Head' };
console.log(part.bone === 'Head' ? '爆頭' : '打到身體');
```

## RagdollData
Ragdoll 元件的資料。`follow`：恢復時把角色搬到倒下的位置；`status`、`error` 由引擎寫入。

```ts
const data: RagdollData = { ...Ragdoll.create(), src: 'physics/ragdolls/soldier.ragdoll.json', blend: 0.6, follow: true };
console.log('混回動畫的秒數：', data.blend, '，現在的狀態：', data.status);
```

## RagdollStatus
狀態：`idle`（動畫控制）、`loading`、`active`（物理控制）、`blending`（混回動畫中）、`error`。

```ts
const canStand = (s: RagdollStatus) => s === 'active';
console.log('倒下時可以站起來：', canStand('active'), '，混回動畫中：', canStand('blending'));
```

## ragdollCodec
Ragdoll 的場景檔存讀規則（布娃娃外掛自動登記）。

```ts
const file = parseSceneFile(`<Scene version="1"><Entity id="npc"><Transform/><Ragdoll src="physics/ragdolls/soldier.ragdoll.json" blend="0.5"/></Entity></Scene>`);
const npc = spawnSceneFile(world, file).entities.get('npc')!;
console.log('讀到：', world.require(npc, Ragdoll).src, '；元件名稱：', ragdollCodec.type.name);
```

## RagdollsKey
系統、腳本裡用 `world.getResource(RagdollsKey)` 取得 `ragdolls`。

```ts
console.log('和 engine.ts 的 ragdolls 同一個：', world.requireResource(RagdollsKey) === ragdolls);
```

## RagdollFile
布娃娃設定檔（`public/physics/ragdolls/*.ragdoll.json`）的內容：總重與每一段。`layer` 是碰撞層（例如 corpse），省略時各段之間不碰撞、和其他東西都碰撞。

```ts
const file: RagdollFile = {
  format: 'hero-ragdoll', version: 1, totalMass: 80, layer: 'corpse',
  bones: [{ bone: 'Hips', rest: [0, 0, 0, 1], shape: 'box', size: [0.3, 0.2, 0.2], mass: 1 }],
};
console.log('每一段的質量是比例，總重', file.totalMass, '公斤分給', file.bones.length, '段');
```

## RagdollBone
一段：哪根骨頭、碰撞形狀、質量比例、和上一段之間的關節。

```ts
const shin: RagdollBone = {
  bone: 'LeftLeg', parent: 'LeftUpLeg', rest: [0, 0, 0, 1],
  shape: 'capsule', direction: [0, -1, 0], offset: [0, -0.21, 0], radius: 0.06, length: 0.3, mass: 0.05,
  joint: { type: 'hinge', axis: [1, 0, 0], limits: [0, 140] },
};
console.log(shin.bone, '接在', shin.parent, '，最多彎', shin.joint?.limits?.[1], '度');
```

## RagdollJoint
一段和上一段之間的關節：膝蓋、手肘用 `hinge`（只往一個方向彎），其他用 `ball`（`swing` 往旁邊擺、`twist` 扭轉）。

```ts
const shoulder: RagdollJoint = { type: 'ball', axis: [1, 0, 0], swing: 80, twist: [-60, 60] };
const elbow: RagdollJoint = { type: 'hinge', axis: [0, 1, 0], limits: [0, 145] };
console.log(shoulder.type, shoulder.swing, elbow.type, elbow.limits);
```

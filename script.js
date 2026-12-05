// 아이콘 초기화
lucide.createIcons();

// ==========================================
// 1. 전역 상태 및 설정
// ==========================================
const MAX_PLAYERS = 8; // 방장 포함 최대 8인
const WORLD_WIDTH = 720;
const WORLD_HEIGHT = 1850;
const FINISH_Y = 1750;

const COLORS = [
    '#f43f5e', '#3b82f6', '#10b981', '#f59e0b',
    '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16',
    '#f97316', '#6366f1', '#14b8a6', '#eab308'
];

const urlParams = new URLSearchParams(window.location.search);
const targetRoomId = urlParams.get('room');
const isHost = !targetRoomId;

let peer = null;
let myPeerId = '';
let myNickname = isHost ? '방장' : '';
let connections = []; // Host용: 연결된 관전자 conn 목록
let hostConn = null;    // Viewer용: 방장 연결 객체

// 접속자 목록 (최대 8명: 방장 + 관전자)
let participants = [
    { id: 'host', name: '방장', isHost: true }
];

// 물리/게임 상태
let engine, world;
let marbles = [];
let rotatingObstacles = [];
let finishedMarbles = [];
let isRacing = false;
let isFinished = false;
let cameraY = 0;
let syncTimer = 0;

// Viewer 렌더링용 동기화 상태
let remoteState = {
    marbles: [],
    finished: [],
    cameraY: 0,
    isRacing: false,
    winner: null,
    winCondition: 'first',
    mapType: 'canyon',
    climax: false,
    angle: 0
};

// DOM 요소
const canvas = document.getElementById('worldCanvas');
const ctx = canvas.getContext('2d');
const viewerListEl = document.getElementById('viewerList');
const viewerCountBadge = document.getElementById('viewerCountBadge');
const entriesInput = document.getElementById('entriesInput');
const leaderboardList = document.getElementById('leaderboardList');
const aliveCountText = document.getElementById('aliveCountText');
const climaxBanner = document.getElementById('climaxBanner');

// ==========================================
// 2. 유틸리티 함수
// ==========================================
function showToast(msg) {
    const toast = document.getElementById('toast');
    toast.textContent = msg;
    toast.classList.remove('opacity-0');
    setTimeout(() => toast.classList.add('opacity-0'), 2600);
}

function getColorForName(name) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
        hash = name.charCodeAt(i) + ((hash << 5) - hash);
    }
    return COLORS[Math.abs(hash) % COLORS.length];
}

function spawnFloatingEmoji(emoji, senderName = '') {
    const layer = document.getElementById('reactionLayer');
    const el = document.createElement('div');
    el.className = 'floating-emoji flex flex-col items-center';
    const leftPercent = 20 + Math.random() * 60;
    el.style.left = `${leftPercent}%`;
    el.innerHTML = `<span>${emoji}</span>${senderName ? `<span class="text-[10px] bg-slate-900/80 text-slate-200 px-1.5 rounded-full mt-0.5">${senderName}</span>` : ''}`;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 1800);
}

// ==========================================
// 3. 관전자 목록 & "관전자 이름 입력하기" 기능
// ==========================================
function renderViewerList() {
    viewerCountBadge.textContent = `${participants.length} / ${MAX_PLAYERS}`;
    viewerListEl.innerHTML = '';

    participants.forEach((p) => {
        const chip = document.createElement('span');
        chip.className = `inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium border ${
            p.isHost
                ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40'
                : 'bg-slate-700/80 text-slate-200 border-slate-600'
        }`;
        chip.innerHTML = `
      <span class="w-1.5 h-1.5 rounded-full ${p.isHost ? 'bg-indigo-400' : 'bg-emerald-400'}"></span>
      <span>${p.name}</span>
    `;
        viewerListEl.appendChild(chip);
    });
}

// 핵심 기능: 관전자 이름 입력하기 버튼 동작
document.getElementById('importViewersBtn').addEventListener('click', () => {
    if (!isHost) {
        showToast('방장만 참가자 명단을 수정할 수 있습니다.');
        return;
    }
    if (participants.length === 0) {
        showToast('현재 접속 중인 관전자가 없습니다.');
        return;
    }

    // 현재 접속 중인 모든 참가자(최대 8명)의 이름을 추출
    const names = participants.map(p => p.name.trim()).filter(Boolean);
    const currentVal = entriesInput.value.trim();

    // 기존 입력값이 있으면 뒤에 이어 붙이고, 비어있으면 바로 채움
    if (currentVal.length > 0) {
        entriesInput.value = `${currentVal}, ${names.join(', ')}`;
    } else {
        entriesInput.value = names.join(', ');
    }

    showToast(`접속자 ${names.length}명의 볼이 명단에 추가되었습니다!`);
    if (!isRacing) {
        setupWorld();
    }
});

// 혼자서도 8인 관전 테스트가 가능하도록 가상 관전자 추가 버튼 제공
const DUMMY_NAMES = ['민수', '지영', '현우', '서연', '도윤', '하은', '준호'];
document.getElementById('addDummyViewerBtn').addEventListener('click', () => {
    if (!isHost) return;
    if (participants.length >= MAX_PLAYERS) {
        showToast('최대 인원(8명)이 모두 찼습니다.');
        return;
    }
    const usedNames = new Set(participants.map(p => p.name));
    const candidate = DUMMY_NAMES.find(n => !usedNames.has(n)) || `관전자${participants.length}`;
    participants.push({
        id: 'dummy-' + Date.now(),
        name: candidate,
        isHost: false
    });
    renderViewerList();
    broadcastParticipants();
    showToast(`가상 관전자 '${candidate}' 입장 (${participants.length}/${MAX_PLAYERS})`);
});

document.getElementById('clearEntriesBtn').addEventListener('click', () => {
    if (!isHost) return;
    entriesInput.value = '';
    if (!isRacing) setupWorld();
});

// ==========================================
// 4. WebRTC (PeerJS) 8인 실시간 동기화
// ==========================================
function initNetwork() {
    if (isHost) {
        const shortId = 'mr-' + Math.random().toString(36).substring(2, 7);
        peer = new Peer(shortId);

        peer.on('open', (id) => {
            myPeerId = id;
            document.getElementById('roomCodeText').textContent = id;
        });

        peer.on('connection', (conn) => {
            conn.on('data', (data) => {
                if (data.type === 'join') {
                    if (participants.length >= MAX_PLAYERS) {
                        conn.send({ type: 'full' });
                        setTimeout(() => conn.close(), 300);
                        return;
                    }
                    const cleanName = (data.name || '관전자').slice(0, 12);
                    connections.push(conn);
                    participants.push({ id: conn.peer, name: cleanName, isHost: false });
                    renderViewerList();
                    broadcastParticipants();
                    showToast(`👋 '${cleanName}'님이 관전방에 입장했습니다!`);
                } else if (data.type === 'reaction') {
                    spawnFloatingEmoji(data.emoji, data.name);
                    broadcastToViewers({ type: 'reaction', emoji: data.emoji, name: data.name });
                }
            });

            conn.on('close', () => {
                const leftUser = participants.find(p => p.id === conn.peer);
                connections = connections.filter(c => c.peer !== conn.peer);
                participants = participants.filter(p => p.id !== conn.peer);
                renderViewerList();
                broadcastParticipants();
                if (leftUser) showToast(`'${leftUser.name}'님이 퇴장했습니다.`);
            });
        });
    } else {
        // 관전자 모드 UI 세팅
        document.getElementById('roleBadge').textContent = '관전자 (Viewer)';
        document.getElementById('roleBadge').className = 'text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30';
        document.getElementById('hostControls').classList.add('hidden');
        document.getElementById('addDummyViewerBtn').classList.add('hidden');
        document.getElementById('importViewersBtn').classList.add('hidden');
        document.getElementById('viewerNotice').classList.remove('hidden');
        document.getElementById('roomCodeText').textContent = targetRoomId;

        // 닉네임 입력 모달 표시
        const joinModal = document.getElementById('joinModal');
        joinModal.classList.remove('hidden');

        document.getElementById('confirmJoinBtn').addEventListener('click', () => {
            const val = document.getElementById('joinNicknameInput').value.trim();
            myNickname = val || `관전자_${Math.floor(Math.random() * 90 + 10)}`;
            joinModal.classList.add('hidden');
            connectToHost();
        });
    }
}

function connectToHost() {
    peer = new Peer();
    peer.on('open', () => {
        hostConn = peer.connect(targetRoomId);
        hostConn.on('open', () => {
            hostConn.send({ type: 'join', name: myNickname });
            showToast('방에 연결되었습니다!');
        });

        hostConn.on('data', (data) => {
            if (data.type === 'full') {
                alert('방 정원(최대 8명)이 가득 찼습니다.');
                window.location.href = window.location.pathname;
            } else if (data.type === 'participants') {
                participants = data.list;
                renderViewerList();
            } else if (data.type === 'state') {
                const prevWinner = remoteState.winner;
                remoteState = data.state;
                updateLeaderboardUI(remoteState.marbles, remoteState.finished);
                climaxBanner.classList.toggle('hidden', !remoteState.climax);

                if (remoteState.winner && !prevWinner) {
                    showWinnerModal(remoteState.winner, remoteState.winCondition);
                } else if (!remoteState.winner) {
                    document.getElementById('winnerModal').classList.add('hidden');
                }
            } else if (data.type === 'reaction') {
                spawnFloatingEmoji(data.emoji, data.name);
            }
        });

        hostConn.on('close', () => {
            showToast('방장과의 연결이 종료되었습니다.');
            document.getElementById('connDot').className = 'w-2 h-2 rounded-full bg-rose-500';
        });
    });
}

function broadcastToViewers(payload) {
    connections.forEach(conn => {
        if (conn.open) conn.send(payload);
    });
}

function broadcastParticipants() {
    broadcastToViewers({ type: 'participants', list: participants });
}

// 초대 링크 복사
document.getElementById('copyInviteBtn').addEventListener('click', () => {
    const roomId = isHost ? myPeerId : targetRoomId;
    if (!roomId) return;
    const inviteUrl = `${window.location.origin}${window.location.pathname}?room=${roomId}`;
    navigator.clipboard.writeText(inviteUrl).then(() => {
        showToast('초대 링크가 복사되었습니다! (최대 8인 동시 관전)');
    });
});

// 이모지 리액션 전송
document.querySelectorAll('.reaction-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        const emoji = btn.dataset.emoji;
        spawnFloatingEmoji(emoji, myNickname);
        if (isHost) {
            broadcastToViewers({ type: 'reaction', emoji, name: myNickname });
        } else if (hostConn && hostConn.open) {
            hostConn.send({ type: 'reaction', emoji, name: myNickname });
        }
    });
});

// ==========================================
// 5. Matter.js 물리 엔진 & 맵 구성 (Host 전용)
// ==========================================
function parseEntries() {
    const raw = entriesInput.value;
    const tokens = raw.split(/[\n,]+/).map(t => t.trim()).filter(Boolean);
    const parsed = [];

    tokens.forEach(token => {
        const match = token.match(/^(.+?)\*(\d+)$/);
        if (match) {
            const name = match[1].trim();
            const count = Math.min(parseInt(match[2], 10), 30); // 구슬 폭주 방지
            for (let i = 0; i < count; i++) {
                parsed.push({ name, color: getColorForName(name) });
            }
        } else {
            parsed.push({ name: token, color: getColorForName(token) });
        }
    });

    return parsed.length > 0 ? parsed : [{ name: '기본볼', color: '#6366f1' }];
}

function setupWorld() {
    if (!isHost) return;
    const { Engine, World, Bodies } = Matter;

    if (engine) {
        World.clear(engine.world);
        Engine.clear(engine);
    }

    engine = Engine.create();
    engine.gravity.y = 0.85;
    world = engine.world;

    marbles = [];
    rotatingObstacles = [];
    finishedMarbles = [];
    isRacing = false;
    isFinished = false;
    cameraY = 0;
    climaxBanner.classList.add('hidden');
    document.getElementById('winnerModal').classList.add('hidden');

    const wallOptions = { isStatic: true, friction: 0.05, restitution: 0.6, render: { fillStyle: '#1e293b' } };

    // 외벽 및 깔때기형 하단 유도벽
    World.add(world, [
        Bodies.rectangle(15, WORLD_HEIGHT / 2, 30, WORLD_HEIGHT, wallOptions),
        Bodies.rectangle(WORLD_WIDTH - 15, WORLD_HEIGHT / 2, 30, WORLD_HEIGHT, wallOptions),
        // 결승선 직전 깔때기 경사
        Bodies.rectangle(130, FINISH_Y - 70, 260, 20, { ...wallOptions, angle: 0.38 }),
        Bodies.rectangle(WORLD_WIDTH - 130, FINISH_Y - 70, 260, 20, { ...wallOptions, angle: -0.38 })
    ]);

    // 선택된 맵 장애물 배치
    const mapType = document.getElementById('mapSelect').value;
    buildMapObstacles(mapType);

    // 구슬 생성 (상단 대기 구역에 격자 배치)
    const entries = parseEntries();
    // 랜덤 셔플
    for (let i = entries.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [entries[i], entries[j]] = [entries[j], entries[i]];
    }

    const cols = 10;
    const spacingX = 52;
    const startX = (WORLD_WIDTH - (Math.min(entries.length, cols) - 1) * spacingX) / 2;

    entries.forEach((entry, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const jitterX = (Math.random() - 0.5) * 10;
        const x = startX + col * spacingX + jitterX;
        const y = 90 + row * 34;

        const body = Bodies.circle(x, y, 13, {
            restitution: 0.72,
            friction: 0.005,
            frictionAir: 0.001,
            density: 0.04,
            isStatic: true // 시작 버튼 누르기 전까지 고정
        });

        marbles.push({
            id: idx,
            name: entry.name,
            color: entry.color,
            body,
            finished: false,
            rank: null
        });
        World.add(world, body);
    });

    updateLeaderboardUI(
        marbles.map(m => ({ name: m.name, color: m.color, y: m.body.position.y, finished: false })),
        []
    );
    broadcastGameState(null);
}

function buildMapObstacles(mapType) {
    const { World, Bodies } = Matter;
    const pegOpt = { isStatic: true, restitution: 0.85, friction: 0 };
    const barOpt = { isStatic: true, restitution: 0.6, friction: 0.05 };

    // 공통 핀볼 범퍼 그리드
    for (let row = 0; row < 12; row++) {
        const y = 280 + row * 110;
        const isEven = row % 2 === 0;
        const count = isEven ? 6 : 5;
        const gap = (WORLD_WIDTH - 140) / (count - 1);

        for (let i = 0; i < count; i++) {
            const x = 70 + i * gap + (isEven ? 0 : 15);
            World.add(world, Bodies.circle(x, y, 10, pegOpt));
        }
    }

    if (mapType === 'canyon') {
        // 지그재그 슬라이드 바
        World.add(world, [
            Bodies.rectangle(190, 480, 240, 14, { ...barOpt, angle: 0.25 }),
            Bodies.rectangle(WORLD_WIDTH - 190, 700, 240, 14, { ...barOpt, angle: -0.25 }),
            Bodies.rectangle(190, 950, 240, 14, { ...barOpt, angle: 0.25 }),
            Bodies.rectangle(WORLD_WIDTH - 190, 1200, 240, 14, { ...barOpt, angle: -0.25 }),
            Bodies.rectangle(WORLD_WIDTH / 2, 1430, 180, 16, { ...barOpt, angle: 0 })
        ]);
    } else if (mapType === 'windmill') {
        // 회전 풍차 장애물 추가
        const spinners = [
            { x: 220, y: 550, w: 190, speed: 0.045 },
            { x: WORLD_WIDTH - 220, y: 550, w: 190, speed: -0.045 },
            { x: WORLD_WIDTH / 2, y: 880, w: 240, speed: 0.055 },
            { x: 220, y: 1220, w: 190, speed: -0.05 },
            { x: WORLD_WIDTH - 220, y: 1220, w: 190, speed: 0.05 }
        ];
        spinners.forEach(sp => {
            const bar = Bodies.rectangle(sp.x, sp.y, sp.w, 14, { isStatic: true, restitution: 0.9 });
            rotatingObstacles.push({ body: bar, speed: sp.speed });
            World.add(world, bar);
        });
    }
}

function startRace() {
    if (!isHost || isRacing) return;
    if (isFinished) setupWorld();

    isRacing = true;
    marbles.forEach(m => {
        Matter.Body.setStatic(m.body, false);
        // 미세한 초기 수평 속도 부여
        Matter.Body.setVelocity(m.body, { x: (Math.random() - 0.5) * 3, y: 0 });
    });
    showToast('레이스가 시작되었습니다!');
}

document.getElementById('startBtn').addEventListener('click', startRace);
document.getElementById('resetBtn').addEventListener('click', () => {
    if (!isHost) return;
    setupWorld();
});
document.getElementById('mapSelect').addEventListener('change', () => {
    if (isHost && !isRacing) setupWorld();
});

// ==========================================
// 6. 게임 루프 & 렌더링
// ==========================================
function resizeCanvas() {
    const wrapper = document.getElementById('canvasWrapper');
    canvas.width = wrapper.clientWidth;
    canvas.height = wrapper.clientHeight;
}
window.addEventListener('resize', resizeCanvas);
resizeCanvas();

function updateLeaderboardUI(activeList, finishedList) {
    const sortedActive = [...activeList]
        .filter(m => !m.finished)
        .sort((a, b) => b.y - a.y);

    const combined = [
        ...finishedList.map(f => ({ ...f, done: true })),
        ...sortedActive.map(a => ({ ...a, done: false }))
    ];

    aliveCountText.textContent = `${finishedList.length}/${combined.length}`;
    leaderboardList.innerHTML = '';

    combined.slice(0, 7).forEach((item, idx) => {
        const li = document.createElement('li');
        li.className = 'flex items-center justify-between gap-2 py-0.5';
        li.innerHTML = `
      <div class="flex items-center gap-1.5 truncate">
        <span class="font-mono text-[10px] w-4 text-slate-400">${idx + 1}</span>
        <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${item.color}"></span>
        <span class="truncate ${item.done ? 'text-amber-300 font-bold' : 'text-slate-200'}">${item.name}</span>
      </div>
      ${item.done ? '<span class="text-[10px] text-amber-400 font-bold">GOAL</span>' : ''}
    `;
        leaderboardList.appendChild(li);
    });
}

function showWinnerModal(winnerName, condition) {
    document.getElementById('winnerConditionLabel').textContent =
        condition === 'first' ? '🏆 1등 최종 당첨!' : '💀 꼴찌 최종 당첨!';
    document.getElementById('winnerNameText').textContent = winnerName;
    document.getElementById('winnerModal').classList.remove('hidden');
}

document.getElementById('closeWinnerModalBtn').addEventListener('click', () => {
    document.getElementById('winnerModal').classList.add('hidden');
});

function broadcastGameState(winnerName) {
    if (!isHost) return;
    const winCondition = document.getElementById('winConditionSelect').value;
    const mapType = document.getElementById('mapSelect').value;
    const state = {
        marbles: marbles.map(m => ({
            x: Math.round(m.body.position.x),
            y: Math.round(m.body.position.y),
            color: m.color,
            name: m.name,
            finished: m.finished
        })),
        finished: finishedMarbles,
        cameraY: Math.round(cameraY),
        isRacing,
        winner: winnerName,
        winCondition,
        mapType,
        climax: !climaxBanner.classList.contains('hidden'),
        angle: rotatingObstacles.length > 0 ? rotatingObstacles[0].body.angle : 0
    };
    broadcastToViewers({ type: 'state', state });
}

function gameLoop() {
    requestAnimationFrame(gameLoop);

    if (isHost && engine) {
        // 회전 장애물 업데이트
        rotatingObstacles.forEach(obs => {
            Matter.Body.setAngle(obs.body, obs.body.angle + obs.speed);
        });

        // 결승선 근접 시 슬로우 모션 판정
        let timeScale = 1.0;
        let isClimax = false;
        const activeMarbles = marbles.filter(m => !m.finished);
        const winCondition = document.getElementById('winConditionSelect').value;

        if (isRacing && activeMarbles.length > 0) {
            const leadY = Math.max(...activeMarbles.map(m => m.body.position.y));
            const nearFinish = leadY > FINISH_Y - 190;
            const isDecisiveMoment =
                (winCondition === 'first' && finishedMarbles.length === 0 && nearFinish) ||
                (winCondition === 'last' && activeMarbles.length === 1 && nearFinish);

            if (isDecisiveMoment) {
                timeScale = 0.35;
                isClimax = true;
            }
        }
        climaxBanner.classList.toggle('hidden', !isClimax);

        Matter.Engine.update(engine, (1000 / 60) * timeScale);

        // 결승선 통과 체크
        if (isRacing) {
            marbles.forEach(m => {
                if (!m.finished && m.body.position.y >= FINISH_Y) {
                    m.finished = true;
                    finishedMarbles.push({ name: m.name, color: m.color });

                    // 당첨 조건 달성 확인
                    if (winCondition === 'first' && finishedMarbles.length === 1) {
                        isRacing = false;
                        isFinished = true;
                        showWinnerModal(m.name, 'first');
                        broadcastGameState(m.name);
                    } else if (winCondition === 'last' && finishedMarbles.length === marbles.length) {
                        isRacing = false;
                        isFinished = true;
                        showWinnerModal(m.name, 'last');
                        broadcastGameState(m.name);
                    }
                }
            });

            // 카메라 추적 (선두 또는 마지막 주자 따라가기)
            const remaining = marbles.filter(m => !m.finished);
            if (remaining.length > 0) {
                const targetY = winCondition === 'first'
                    ? Math.max(...remaining.map(m => m.body.position.y))
                    : Math.min(...remaining.map(m => m.body.position.y));
                const desiredCam = Math.max(0, Math.min(WORLD_HEIGHT - 600, targetY - 280));
                cameraY += (desiredCam - cameraY) * 0.08;
            }

            updateLeaderboardUI(
                marbles.map(m => ({ name: m.name, color: m.color, y: m.body.position.y, finished: m.finished })),
                finishedMarbles
            );
        }

        // 관전자에게 초당 약 20회 상태 브로드캐스트
        syncTimer++;
        if (syncTimer % 3 === 0) {
            broadcastGameState(isFinished && finishedMarbles.length > 0 ? finishedMarbles[finishedMarbles.length - 1].name : null);
        }
    }

    renderScene();
}

function renderScene() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // 화면 비율에 맞춰 월드 스케일 조정
    const scale = Math.min(canvas.width / WORLD_WIDTH, 1.05);
    const offsetX = (canvas.width - WORLD_WIDTH * scale) / 2;
    const currentCamY = isHost ? cameraY : remoteState.cameraY;

    ctx.save();
    ctx.translate(offsetX, -currentCamY * scale);
    ctx.scale(scale, scale);

    // 배경 그리드
    ctx.strokeStyle = '#131b2e';
    ctx.lineWidth = 1;
    for (let x = 0; x <= WORLD_WIDTH; x += 40) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, WORLD_HEIGHT); ctx.stroke();
    }
    for (let y = 0; y <= WORLD_HEIGHT; y += 40) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(WORLD_WIDTH, y); ctx.stroke();
    }

    // 결승선 (체크무늬 라인)
    const tileSize = 16;
    for (let x = 30; x < WORLD_WIDTH - 30; x += tileSize) {
        const isEven = Math.floor(x / tileSize) % 2 === 0;
        ctx.fillStyle = isEven ? '#f8fafc' : '#1e293b';
        ctx.fillRect(x, FINISH_Y, tileSize, 12);
        ctx.fillStyle = isEven ? '#1e293b' : '#f8fafc';
        ctx.fillRect(x, FINISH_Y + 12, tileSize, 12);
    }

    // 정적 바디 및 장애물 렌더링
    if (isHost && world) {
        const bodies = Matter.Composite.allBodies(world);
        bodies.forEach(b => {
            if (!b.isStatic) return;
            ctx.beginPath();
            const verts = b.vertices;
            ctx.moveTo(verts[0].x, verts[0].y);
            for (let i = 1; i < verts.length; i++) ctx.lineTo(verts[i].x, verts[i].y);
            ctx.closePath();
            ctx.fillStyle = b.circleRadius ? '#38bdf8' : '#334155';
            ctx.fill();
            if (b.circleRadius) {
                ctx.strokeStyle = '#0284c7';
                ctx.lineWidth = 2;
                ctx.stroke();
            }
        });
    } else if (!isHost) {
        // 관전자용 간소화 맵 렌더링
        ctx.fillStyle = '#334155';
        ctx.fillRect(0, 0, 30, WORLD_HEIGHT);
        ctx.fillRect(WORLD_WIDTH - 30, 0, 30, WORLD_HEIGHT);

        for (let row = 0; row < 12; row++) {
            const y = 280 + row * 110;
            const isEven = row % 2 === 0;
            const count = isEven ? 6 : 5;
            const gap = (WORLD_WIDTH - 140) / (count - 1);
            for (let i = 0; i < count; i++) {
                const x = 70 + i * gap + (isEven ? 0 : 15);
                ctx.beginPath();
                ctx.arc(x, y, 10, 0, Math.PI * 2);
                ctx.fillStyle = '#38bdf8';
                ctx.fill();
            }
        }
    }

    // 구슬 렌더링
    const renderMarbles = isHost
        ? marbles.map(m => ({ x: m.body.position.x, y: m.body.position.y, color: m.color, name: m.name }))
        : remoteState.marbles;

    renderMarbles.forEach(m => {
        // 구슬 본체
        ctx.beginPath();
        ctx.arc(m.x, m.y, 13, 0, Math.PI * 2);
        ctx.fillStyle = m.color;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        // 구슬 하이라이트
        ctx.beginPath();
        ctx.arc(m.x - 4, m.y - 4, 3.5, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,255,255,0.65)';
        ctx.fill();

        // 이름표
        ctx.font = 'bold 11px Pretendard, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = '#f8fafc';
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 4;
        ctx.fillText(m.name, m.x, m.y - 18);
        ctx.shadowBlur = 0;
    });

    ctx.restore();
}

// 초기 실행
renderViewerList();
initNetwork();
if (isHost) {
    setupWorld();
}
gameLoop();
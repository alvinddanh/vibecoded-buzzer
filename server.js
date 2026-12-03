const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const DISCONNECT_GRACE_MS = 30000; // 30 giây

let gameState = {
    isLocked: true,
    mode: 'buzzer_only',
    queue: [],
    unlockedAt: null,
    endTime: null,
    allowedOptions: 'ABCD',
    autoLockLimit: null,
    participants: [] // Chỉ lưu danh sách thí sinh (role === 'player')
};

let lockTimeout = null;
const disconnectTimers = new Map(); // key: player name -> timeoutId

// Hàm hỗ trợ để gửi state phù hợp từng vai trò (ẩn queue khỏi người chơi)
function broadcastState(target = io) {
    const publicParticipants = gameState.participants.filter(p => p.role !== 'admin');
    const now = Date.now();

    const emitToSocket = (sock) => {
        if (sock.data.role === 'player') {
            const myBuzz = sock.data.userName
                ? gameState.queue.find(q => q.name === sock.data.userName) || null
                : null;

            sock.emit('state_update', {
                isLocked: gameState.isLocked,
                mode: gameState.mode,
                queue: [],
                queueCount: gameState.queue.length,
                myBuzz,
                unlockedAt: gameState.unlockedAt,
                endTime: gameState.endTime,
                allowedOptions: gameState.allowedOptions,
                autoLockLimit: gameState.autoLockLimit,
                participants: publicParticipants,
                serverTime: now
            });
            return;
        }

        sock.emit('state_update', {
            ...gameState,
            queueCount: gameState.queue.length,
            participants: publicParticipants,
            serverTime: now
        });
    };

    if (target === io) {
        for (const [, sock] of io.sockets.sockets) {
            emitToSocket(sock);
        }
    } else {
        emitToSocket(target);
    }
}

function removeParticipantByName(name) {
    disconnectTimers.delete(name);
    const beforeLen = gameState.participants.length;
    gameState.participants = gameState.participants.filter(p => p.name !== name);
    if (gameState.participants.length !== beforeLen) {
        broadcastState();
    }
}

io.on('connection', (socket) => {
    // Gửi state riêng cho người vừa kết nối
    broadcastState(socket);

    socket.on('login', (name) => {
        const cleanName = String(name || '').trim();
        if (!cleanName) return;

        if (cleanName === "admin000") {
            socket.data.role = 'admin';
            socket.emit('login_success', { role: 'admin', name: cleanName });
            broadcastState(socket);
            console.log(`[+] Quản trò đã tham gia: ${cleanName}`);
            return;
        }

        const now = Date.now();
        if (disconnectTimers.has(cleanName)) {
            clearTimeout(disconnectTimers.get(cleanName));
            disconnectTimers.delete(cleanName);
        }

        const existingIndex = gameState.participants.findIndex(p => p.name === cleanName);
        if (existingIndex !== -1) {
            const prev = gameState.participants[existingIndex];
            gameState.participants[existingIndex] = {
                ...prev,
                id: socket.id,
                role: 'player',
                connected: true,
                disconnectedAt: null,
                isIndividuallyLocked: Boolean(prev.isIndividuallyLocked)
            };
        } else {
            gameState.participants.push({
                id: socket.id,
                name: cleanName,
                role: 'player',
                joinedAt: now,
                connected: true,
                disconnectedAt: null,
                isIndividuallyLocked: false
            });
        }

        socket.data.role = 'player';
        socket.data.userName = cleanName;
        socket.emit('login_success', { role: 'player', name: cleanName });
        console.log(`[+] Người chơi đã tham gia: ${cleanName}`);

        broadcastState();
    });

    socket.on('disconnect', () => {
        if (socket.data.role === 'admin') return;

        const userName = socket.data.userName;
        if (!userName) return;

        const participant = gameState.participants.find(p => p.name === userName);
        if (!participant) return;

        if (participant.id !== socket.id) return;

        participant.connected = false;
        participant.disconnectedAt = Date.now();
        broadcastState();

        if (disconnectTimers.has(userName)) {
            clearTimeout(disconnectTimers.get(userName));
        }

        const timerId = setTimeout(() => {
            removeParticipantByName(userName);
        }, DISCONNECT_GRACE_MS);

        disconnectTimers.set(userName, timerId);
    });

    socket.on('admin_action', (data) => {
        switch (data.action) {
            case 'change_mode':
                gameState.mode = data.mode;
                if (data.allowedOptions) gameState.allowedOptions = data.allowedOptions;
                gameState.queue = [];
                break;
            case 'update_options':
                gameState.allowedOptions = data.allowedOptions;
                break;
            case 'toggle_lock':
                gameState.isLocked = data.isLocked;
                clearTimeout(lockTimeout);
                if (!gameState.isLocked) {
                    gameState.unlockedAt = Date.now();
                    gameState.endTime = null;
                }
                break;
            case 'toggle_individual_lock': {
                const targetName = String(data.name || '').trim();
                const participant = gameState.participants.find(p => p.name === targetName);
                if (participant) {
                    participant.isIndividuallyLocked = Boolean(data.isLocked);
                }
                break;
            }
            case 'clear_queue':
                gameState.queue = [];
                break;
            case 'clear_and_unlock':
                gameState.queue = [];
                gameState.isLocked = false;
                clearTimeout(lockTimeout);
                gameState.unlockedAt = Date.now();
                gameState.endTime = null;
                break;
            case 'start_timer': {
                const durationMs = data.seconds * 1000;
                gameState.isLocked = false;
                gameState.queue = [];
                gameState.unlockedAt = Date.now();
                gameState.endTime = gameState.unlockedAt + durationMs;

                clearTimeout(lockTimeout);
                lockTimeout = setTimeout(() => {
                    gameState.isLocked = true;
                    broadcastState();
                }, durationMs);
                break;
            }
            case 'set_auto_lock_limit': {
                const parsed = parseInt(data.limit, 10);
                gameState.autoLockLimit = Number.isInteger(parsed) && parsed > 0 ? parsed : null;

                if (
                    !gameState.isLocked &&
                    gameState.autoLockLimit !== null &&
                    gameState.queue.length >= gameState.autoLockLimit
                ) {
                    gameState.isLocked = true;
                    clearTimeout(lockTimeout);
                }
                break;
            }
        }
        broadcastState();
    });

    socket.on('buzz', (playerData) => {
        if (gameState.isLocked) return;

        const cleanName = String(playerData?.name || '').trim();
        const participant = gameState.participants.find(p => p.name === cleanName);

        // Chặn nếu thí sinh đang bị khóa chuông riêng
        if (participant && participant.isIndividuallyLocked) return;

        const alreadyBuzzed = gameState.queue.find(p => p.name === cleanName);
        if (!alreadyBuzzed) {
            let timeTaken = "0.00";
            if (gameState.unlockedAt) {
                timeTaken = ((Date.now() - gameState.unlockedAt) / 1000).toFixed(2);
            }
            gameState.queue.push({
                name: cleanName,
                answer: playerData.answer || '',
                time: timeTaken
            });
            gameState.queue.sort((a, b) => parseFloat(a.time) - parseFloat(b.time));

            if (
                gameState.autoLockLimit !== null &&
                gameState.queue.length >= gameState.autoLockLimit
            ) {
                gameState.isLocked = true;
                clearTimeout(lockTimeout);
            }

            broadcastState();
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Hệ thống đang chạy tại http://localhost:${PORT}`));
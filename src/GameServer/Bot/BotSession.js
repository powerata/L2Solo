const Actor = invoke('GameServer/Actor/Actor');
const World = invoke('GameServer/World/World');
const NpcVisibility = invoke('GameServer/World/NpcVisibility');
const GroundItemVisibility = invoke('GameServer/World/GroundItemVisibility');
const Frame = invoke('Packet/Frame');

// The leader key never owns a disconnected follower. A reassignment, leave
// or world removal drops the previous membership synchronously.
const followers = new WeakMap();
const partyTargets = new WeakMap();
const hunters = new Map();

class BotSession {
    // Index the target, then check role and death at read time. Switching
    // plans while holding a target cannot leave a stale exclusive claim.
    static claimedByOther(id, session, eligible) {
        const owners = hunters.get(Number(id));
        if (owners) for (const other of owners) {
            if (other !== session && other.actor && eligible(other) && !other.actor.state.fetchDead()) return true;
        }
        return false;
    }

    static targeting(entity) {
        return [...(hunters.get(Number(entity.fetchId())) || []), ...(partyTargets.get(entity) || [])];
    }

    get backgroundHuntTarget() { return this._partyTarget; }

    set backgroundHuntTarget(target) {
        if (target === this._partyTarget) return;
        partyTargets.get(this._partyTarget)?.delete(this);
        this._partyTarget = target;
        if (!target || typeof target !== 'object') return;
        if (!partyTargets.has(target)) partyTargets.set(target, new Set());
        partyTargets.get(target).add(this);
    }

    get currentTargetId() { return this._targetId; }

    set currentTargetId(value) {
        if (this._targetId === value) return;
        const old = Number(this._targetId), id = Number(value);
        const previous = hunters.get(old);
        if (previous?.delete(this) && !previous.size) hunters.delete(old);
        this._targetId = value;
        if (!(id > 0)) return;
        if (!hunters.has(id)) hunters.set(id, new Set());
        hunters.get(id).add(this);
    }

    static followersOf(leader) {
        return Array.from(followers.get(leader) || []);
    }

    get followPlayerSession() { return this._leader || null; }

    set followPlayerSession(leader) {
        if (this._leader === leader) return;
        followers.get(this._leader)?.delete(this);
        this._leader = leader;
        if (!leader) return;
        if (!followers.has(leader)) followers.set(leader, new Set());
        followers.get(leader).add(this);
    }

    constructor(username) {
        this.accountId = username;
        this.botSession = true;
        this.socket = {
            write: () => {},
            resetAndDestroy: () => {}
        };
    }

    setActor(properties) {
        World.retireUserActor(this, this.actor);
        this.actor = new Actor(this, properties);
        World.updateUserLocation(this, this.actor);
    }

    fetchAccountId() {
        return this.accountId;
    }

    dataSendToMe(data) {
        // Bots operate internally; no real socket client packets to receive
    }

    dataSendToOthers(data, creature) {
        if (this.populationStaging) return;
        const visibleUsers = typeof World.fetchVisibleRealPlayers === 'function'
            ? World.fetchVisibleRealPlayers(this, creature)
            : World.fetchVisibleUsers(this, creature);
        const recipients = visibleUsers.filter((user) => (
            user.socket &&
            typeof user.socket.write === 'function' &&
            user.accountId !== this.accountId &&
            !String(user.accountId).startsWith('bot_')
        ));
        const HotActorLodPolicy = invoke('GameServer/Bot/AI/HotActorLodPolicy');
        if (!recipients.length) {
            HotActorLodPolicy.recordPacketBroadcast(0, data?.length || 0);
            return;
        }
        if (data?.__relationActor) {
            recipients.forEach(user => user.dataSendToMe
                ? user.dataSendToMe(data)
                : user.socket.write(this.packData(invoke('GameServer/Network/Response').relationChanged(data.__relationActor, user.actor))));
            HotActorLodPolicy.recordPacketBroadcast(recipients.length, data.length);
            return;
        }
        const packet = this.packData(data);
        if (!packet) return; // longer than a frame: not sent (counted, Frame.pack)
        recipients.forEach((user) => {
            if (user.socket && typeof user.socket.write === 'function') {
                if (data?.__movingActor) invoke('GameServer/World/CharacterVisibility').beforeSend(user, data);
                NpcVisibility.trackNpcPacket(user, data);
                if (user.recordOutboundPacket) {
                    user.recordOutboundPacket(data);
                }
                user.socket.write(packet);
                if (data?.__characterActor && user.actor && user.dataSendToMe
                    && invoke('GameServer/Clan/ClanWarRuntime').between(user.actor, data.__characterActor).status !== 'neutral') {
                    user.dataSendToMe(invoke('GameServer/Network/Response').relationChanged(data.__characterActor, user.actor));
                }
                GroundItemVisibility.trackPacket(user, data);
                NpcVisibility.sendNpcMotionAfterInfo(user, data);
                if (data?.__characterActor || data?.[0] === 0x12) invoke('GameServer/World/CharacterVisibility').afterSend(user, data);
            }
        });
        HotActorLodPolicy.recordPacketBroadcast(recipients.length, packet.length);
    }

    dataSendToMeAndOthers(data, creature) {
        this.dataSendToOthers(data, creature);
    }

    // The framed packet, or null when it is longer than a frame (Frame.pack).
    packData(data) {
        return Frame.pack(data);
    }

    error() {
        // Silent error handler
    }
}

module.exports = BotSession;

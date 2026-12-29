module.exports = function (RED) {
    'use strict'

    // Do not register nodes in runtime if settings not provided
    if (!RED.settings.flowforge || !(RED.settings.flowforge.projectID || RED.settings.flowforge.applicationID) || !RED.settings.flowforge.teamID || !RED.settings.flowforge.projectLink) {
        throw new Error('Project Link nodes cannot be loaded: they require a FlowFuse EE environment and a team tier that includes the Project Link feature')
    }

    // Imports
    const crypto = require('crypto')
    const os = require('os')
    const { default: GOT } = require('got')
    const MQTT = require('mqtt')
    const utils = require('../lib/utils.js')
    const InstancesApi = require('../lib/InstancesApi.js').InstancesApi
    const { isValidSubscriptionTopic, isValidPublishTopic } = require('../lib/topics.js')

    // Constants
    const API_VERSION = 'v1'
    const TOPIC_HEADER = 'ff'
    const TOPIC_VERSION = 'v1'
    const TOPIC_TYPE_TEAM = 'p' // ff/v1/<team>/p/<instance|dev:device>/...
    const TOPIC_TYPE_APPLICATION = 'a' // ff/v1/<team>/a/<application>/p/<instance|dev:device>/out/...
    const SCOPE_TEAM = 'team'
    const SCOPE_APPLICATION = 'application'
    const BROADCAST_APPLICATION = 'application' // project link in/out `broadcast` value for an application broadcast
    const DEFAULT_PROJECT_CACHE_AGE = 30 * 1000 // 30 seconds
    const INSTANCES_RETRY_MIN = 30 * 1000 // first retry after 30 seconds (+/- jitter)
    const INSTANCES_RETRY_MAX = 5 * 60 * 1000 // back off to 5 minutes (+/- jitter)
    const ERROR_APPLICATION_SCOPE_NOT_SUPPORTED = 'APPLICATION_SCOPE_NOT_SUPPORTED'
    const ERROR_APPLICATION_NOT_KNOWN = 'APPLICATION_NOT_KNOWN'
    // It is not unreasonable to expect `projectID` and `applicationID` are set for an instance
    // owned device, however an application owned device should not have a projectID.
    // therefore, assume project owned if `projectID` is set
    const OWNER_TYPE = RED.settings.flowforge.projectID ? 'instance' : 'application'
    const featureEnabled = RED.settings.flowforge.projectLink.featureEnabled !== false

    // Generate a unique ID based on the hostname
    // This is then used when in HA/sharedSubscription mode to ensure the instance has
    // a unique clientId that is stable across restarts
    const haInstanceId = crypto.createHash('md5').update(os.hostname()).digest('hex').substring(0, 4)

    // #region JSDoc

    /**
     * An event generated when a link call is executed
     * @typedef {object} MessageEvent
     * @property {string} eventId
     * @property {string} node
     * @property {string} project
     * @property {string} topic
     * @property {number} ts
     */

    /**
     * An array of messageEvent for processing link calls
     * @typedef {Object.<string, MessageEvent>} MessageEvents
     */

    // #endregion JSDoc

    // #region Helpers

    const got = GOT.extend({
        agent: utils.getHTTPProxyAgent(RED.settings.flowforge.forgeURL, { timeout: 4000 })
    })

    const instancesApi = InstancesApi(got, {
        forgeURL: RED.settings.flowforge.forgeURL,
        teamID: RED.settings.flowforge.teamID,
        token: RED.settings.flowforge.projectLink.token,
        API_VERSION,
        DEFAULT_PROJECT_CACHE_AGE
    })

    // The application this instance/device belongs to. Devices are provided this in settings,
    // hosted instances learn it from the platform (see `getInstances`)
    let ownApplicationId = RED.settings.flowforge.applicationID || ''
    // `true` once the platform has confirmed it supports application aware project links
    let supportsApplications = false

    /**
     * Get the instances (and application owned devices) in the team.
     * Also records the application this instance belongs to, if the platform provides it
     * @param {number} [maxAge] - max age of cached data
     */
    async function getInstances (maxAge) {
        const data = await instancesApi.getInstances(maxAge)
        supportsApplications = !!data?.supportsApplications
        if (!ownApplicationId && data?.self?.applicationId) {
            ownApplicationId = data.self.applicationId
        }
        return data
    }

    /**
     * Get the id of the application this instance belongs to, without contacting FlowFuse.
     * Devices know their application from settings, but the platform must also have confirmed it
     * supports application scoped topics. Both are learned by `waitForApplicationId` at start up.
     * @returns {string} the application id
     */
    function getOwnApplicationId () {
        if (!ownApplicationId || !supportsApplications) {
            const err = new Error('Unable to send an application broadcast: the application is not known yet, waiting for FlowFuse')
            err.code = ERROR_APPLICATION_NOT_KNOWN
            throw err
        }
        return ownApplicationId
    }

    // Nodes that need the instances list at startup (to learn the application id, or to check
    // a source/target exists) wait here until FlowFuse answers. One lookup is shared by all
    // waiting nodes. While FlowFuse cannot be reached, it is retried with backoff and jitter,
    // and straight away when the MQTT client connects.
    const instancesWaiters = new Set()
    let instancesLookup = null
    let instancesRetryTimer = null
    let instancesRetryCount = 0

    /**
     * Wait for the instances list
     * @param {object} waiter
     * @param {function(object)} waiter.resolve - called with the instances data
     * @param {function(Error)} waiter.waiting - called each time a lookup fails and will be retried
     * @returns {function} call to stop waiting
     */
    function waitForInstances (waiter) {
        instancesWaiters.add(waiter)
        lookupInstances()
        return function () {
            instancesWaiters.delete(waiter)
            if (!instancesWaiters.size) {
                clearTimeout(instancesRetryTimer)
                instancesRetryTimer = null
                instancesRetryCount = 0
            }
        }
    }

    function lookupInstances () {
        if (instancesLookup || !instancesWaiters.size) {
            return
        }
        clearTimeout(instancesRetryTimer)
        instancesRetryTimer = null
        // clear the in-flight lookup before settling, so a waiter added by a resolve callback starts a new lookup
        instancesLookup = getInstances()
            .finally(() => {
                instancesLookup = null
            })
            .then(data => {
                const waiters = [...instancesWaiters]
                instancesWaiters.clear()
                instancesRetryCount = 0
                waiters.forEach(waiter => waiter.resolve(data))
            }, err => {
                instancesWaiters.forEach(waiter => waiter.waiting(err))
                if (instancesWaiters.size) {
                    const delay = utils.getRetryDelay(instancesRetryCount++, INSTANCES_RETRY_MIN, INSTANCES_RETRY_MAX)
                    instancesRetryTimer = setTimeout(lookupInstances, delay)
                }
            })
            .catch(err => {
                RED.log.error(`Project Link instances lookup failed: ${err.message}`)
            })
    }

    /**
     * Wait for the id of the application this instance belongs to
     * @param {object} waiter
     * @param {function(string)} waiter.resolve - called with the application id
     * @param {function(Error)} waiter.reject - called if FlowFuse does not support application scope
     * @param {function(Error)} waiter.waiting - called each time a lookup fails and will be retried
     * @returns {function} call to stop waiting
     */
    function waitForApplicationId (waiter) {
        return waitForInstances({
            resolve: () => {
                if (!ownApplicationId || !supportsApplications) {
                    const err = new Error('Application scoped messages are not supported by this version of FlowFuse')
                    err.code = ERROR_APPLICATION_SCOPE_NOT_SUPPORTED
                    waiter.reject(err)
                    return
                }
                waiter.resolve(ownApplicationId)
            },
            waiting: waiter.waiting
        })
    }

    /**
     * Check the source/target of a node exists in FlowFuse.
     * If it does not, the node shows `statusText` in red and warns. While FlowFuse cannot be
     * reached, the node warns once, keeps its connection status and the check is retried.
     * @param {object} node - the node to check
     * @param {'source'|'target'} kind - what is being checked (for the warning)
     * @param {string} statusText - the status to show if the check fails
     * @param {function(object):(string|undefined)} check - called with the instances data, returns an error message if the check fails
     * @returns {function} call to stop checking
     */
    function checkTarget (node, kind, statusText, check) {
        let warned = false
        return waitForInstances({
            resolve: data => {
                const error = check(data)
                if (error) {
                    mqtt.deregisterStatus(node) // prevent connections/disconnections from updating the status (this node is in error!)
                    node.status({ fill: 'red', shape: 'dot', text: statusText })
                    node.warn(error)
                }
            },
            waiting: err => {
                if (!warned) {
                    warned = true
                    // connection errors (e.g. ECONNREFUSED to `localhost`) can have an empty message
                    node.warn(`Unable to check ${kind} '${node.project}' with FlowFuse, will keep retrying: ${err.message || err.code || 'unknown error'}`)
                }
            }
        })
    }

    const TARGET_TYPE_STATIC = 'static'

    // an instance id (uuid) or a remote instance id (`dev:<id>`). Anything else would change the shape of the topic
    const VALID_TARGET_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|dev:[A-Za-z0-9]+)$/

    /**
     * Get the id of the target of a node whose target is evaluated per message (`msg` or `env`).
     * FlowFuse is not asked if the target exists, so sending does not depend on it being reachable.
     * @param {object} node - the node (`targetType` and `targetValue` are read from it)
     * @param {object} msg - the message being processed
     * @returns {string} the target id
     * @throws if the target is missing or is not a valid instance id
     */
    function resolveTarget (node, msg) {
        const source = `${node.targetType}.${node.targetValue}`
        let id
        try {
            id = RED.util.evaluateNodeProperty(node.targetValue, node.targetType, node, msg)
        } catch (err) {
            throw new Error(`Unable to read target from ${source}: ${err.message}`)
        }
        if (typeof id !== 'string' || !VALID_TARGET_ID.test(id)) {
            throw new Error(`Invalid target: ${source} must be the id of an instance`)
        }
        return id
    }

    const TOPIC_TYPE_STATIC = 'str'
    const TOPIC_TYPE_ENV = 'env'

    /**
     * Get the topic of a node whose topic is not entered in the editor (`msg` or `env`).
     * @param {object} node - the node (`topicType` and `topicValue` are read from it)
     * @param {object} msg - the message being processed (`null` when there is none)
     * @param {function} isValid - tests the topic once it is part of a link topic
     * @returns {string} the topic
     * @throws if the topic cannot be read, an environment variable it uses is not set, or it is not a valid topic
     */
    function resolveTopic (node, msg, isValid) {
        const source = `${node.topicType}.${node.topicValue}`
        if (node.topicType === TOPIC_TYPE_ENV) {
            // an unset variable is read as an empty string: `a/dev-${MISSING}` would quietly become the valid topic `a/dev-`
            const references = [...String(node.topicValue).matchAll(/\$\{([^}]+)\}/g)].map(m => m[1])
            for (const name of references.length ? references : [node.topicValue]) {
                const value = RED.util.evaluateNodeProperty(name, TOPIC_TYPE_ENV, node, msg)
                if (value === undefined || value === null || value === '') {
                    throw new Error(`Unable to read topic from ${source}: environment variable '${name}' is not set`)
                }
            }
        }
        let topic
        try {
            topic = RED.util.evaluateNodeProperty(node.topicValue, node.topicType, node, msg)
        } catch (err) {
            throw new Error(`Unable to read topic from ${source}: ${err.message}`)
        }
        if (typeof topic !== 'string' || topic === '') {
            throw new Error(`Invalid topic: ${source} is not set or is not a string`)
        }
        if (!isValid(buildLinkTopic(node, node.ownId, topic, false))) {
            throw new Error(`Invalid topic: ${source} must be a topic with no + # $ or empty levels`)
        }
        return topic
    }

    // Functions are not carried over the link as code.
    // A link call keeps the functions of the msg it sends in a stash and sends an inert placeholder string in their
    // place, along with the path each function was at. If a placeholder comes back in the response at that same
    // path, the original function is put back so that the nodes downstream of the call still see it.
    const FUNCTION_PLACEHOLDER_PREFIX = 'FN:'
    /**
     * A step of a path to a function. A property name or array index is a string. The entries of a Map and the items of
     * a Set are followed by position as, after transmission, they are no longer reachable by property.
     * @typedef {string | {entry: number, part: 'key'|'value'} | {item: number}} PathSegment
     */
    /** @type {Map<string, {eventId: string, functions: Map<string, {fn: Function, path: PathSegment[]}>}>} stashes of the calls awaiting a response, by eventId */
    const callFunctionStashes = new Map()

    function createFunctionStash (eventId) {
        return { eventId, functions: new Map() }
    }

    function createJsonReplacer (functionStash) {
        // When there is a stash, remember where each object being serialised is, so the path to a function is known
        const links = functionStash ? new WeakMap() : null
        const wrapperKinds = functionStash ? new WeakMap() : null
        return function jsonReplacer (key, value) {
            if (typeof value === 'function') {
                if (!functionStash) {
                    return undefined // dropped, as JSON.stringify does
                }
                const placeholder = `${FUNCTION_PLACEHOLDER_PREFIX}${functionStash.eventId}:${functionStash.functions.size}`
                functionStash.functions.set(placeholder, { fn: value, path: buildFunctionPath(links, wrapperKinds, this, key) })
                return placeholder
            }
            const replaced = replaceValue(value)
            if (links && typeof replaced === 'object' && replaced !== null) {
                links.set(replaced, { holder: this, key })
                if (replaced !== value && (replaced.type === 'Map' || replaced.type === 'Set')) {
                    wrapperKinds.set(replaced, replaced.type)
                }
            }
            return replaced
        }
    }

    /**
     * The path from the msg to the function at `key` of `holder`, as it will be found in the msg that is received.
     * `holder` and the objects above it are what JSON.stringify is serialising, so a Map or Set is the
     * `{ type, data }` wrapper that replaced it.
     * @returns {PathSegment[]}
     */
    function buildFunctionPath (links, wrapperKinds, holder, key) {
        const steps = [{ holder, key }]
        let link = links.get(holder)
        while (link) {
            steps.push({ holder: link.holder, key: link.key })
            link = links.get(link.holder)
        }
        steps.reverse()
        steps.shift() // the step into the msg itself
        const path = []
        for (let i = 0; i < steps.length; i++) {
            const kind = wrapperKinds.get(steps[i].holder)
            if (kind === 'Set' && steps[i].key === 'data' && steps[i + 1]) {
                path.push({ item: Number(steps[i + 1].key) })
                i += 1
            } else if (kind === 'Map' && steps[i].key === 'data' && steps[i + 2]) {
                path.push({ entry: Number(steps[i + 1].key), part: steps[i + 2].key === '0' ? 'key' : 'value' })
                i += 2
            } else {
                path.push(steps[i].key)
            }
        }
        return path
    }

    function replaceValue (value) {
        const wrapper = (type, data) => { return { type, data } }
        if (typeof value === 'undefined') {
            return wrapper('undefined', '')
        } else if (typeof value === 'bigint') {
            return wrapper('bigint', value.toString())
        } else if (typeof value === 'object' && value !== null) {
            // NOTE: Map and Set objects that are built in a function VM do NOT
            // evaluate to true when tested for instanceof Map or Set. Instead
            // constructor.name and .entries/.keys properties are used to determine type
            if (value instanceof Map || (value.constructor?.name === 'Map' && value.entries)) {
                return wrapper('Map', [...value])
            } else if (value instanceof Set || (value.constructor?.name === 'Set' && value.values)) {
                return wrapper('Set', [...value])
            } else if (Buffer.isBuffer(value) || (value.constructor?.name === 'Buffer')) {
                return value.toJSON()
            }
        }
        return value
    }

    function jsonReviver (_key, value) {
        if (typeof value === 'object' && value !== null && value.data !== undefined) {
            if (value.type === 'undefined') {
                // return undefined //doesn't work - returning undefined delete the property
                return null // side effect: undefined becomes null
            } else if (value.type === 'Buffer') {
                return Buffer.from(value.data)
            } else if (value.type === 'bigint') {
                return BigInt(value.data)
            } else if (value.type === 'Map') {
                return new Map(value.data)
            } else if (value.type === 'Set') {
                return new Set(value.data)
            }
        }
        return value
    }

    /**
     * Puts back the functions of a call, in the msg of the response. A function is only put back where it was sent from:
     * its placeholder must still be at the path it replaced. Placeholders anywhere else, and any other string, are left
     * as they are. Only the paths of the functions are followed, the msg is not searched.
     */
    function restoreFunctions (msg, functionStash) {
        for (const [placeholder, { fn, path }] of functionStash.functions) {
            try {
                replaceAtPath(msg, path, placeholder, fn)
            } catch (_err) { /* the msg is not shaped as it was sent: leave the placeholder */ }
        }
    }

    function replaceAtPath (msg, path, placeholder, fn) {
        let holder = msg
        for (let i = 0; i < path.length - 1; i++) {
            holder = getAtSegment(holder, path[i])
            if (typeof holder !== 'object' || holder === null) {
                return
            }
        }
        const segment = path[path.length - 1]
        if (typeof segment === 'string') {
            if (typeof holder === 'object' && !(holder instanceof Map) && !(holder instanceof Set) &&
                Object.hasOwn(holder, segment) && holder[segment] === placeholder) {
                // defineProperty rather than assignment, so that a property named `__proto__` is not a prototype change
                Object.defineProperty(holder, segment, { value: fn, writable: true, enumerable: true, configurable: true })
            }
        } else if (segment.item !== undefined) {
            if (holder instanceof Set) {
                const items = [...holder]
                if (items[segment.item] === placeholder) {
                    items[segment.item] = fn
                    holder.clear()
                    items.forEach(item => holder.add(item))
                }
            }
        } else if (holder instanceof Map) {
            const entries = [...holder]
            const entry = entries[segment.entry]
            if (entry && entry[segment.part === 'key' ? 0 : 1] === placeholder) {
                entry[segment.part === 'key' ? 0 : 1] = fn
                holder.clear()
                entries.forEach(([k, v]) => holder.set(k, v))
            }
        }
    }

    function getAtSegment (holder, segment) {
        if (typeof holder !== 'object' || holder === null) {
            return undefined
        }
        if (typeof segment === 'string') {
            return !(holder instanceof Map) && !(holder instanceof Set) && Object.hasOwn(holder, segment) ? holder[segment] : undefined
        } else if (segment.item !== undefined) {
            return holder instanceof Set ? [...holder][segment.item] : undefined
        }
        return holder instanceof Map ? [...holder][segment.entry]?.[segment.part === 'key' ? 0 : 1] : undefined
    }

    function parseLinkTopic (topic) {
        // 0  1  2          3 4                                    5  6..
        // ff/v1/7N152GxG2p/p/23d79df8-183c-4104-aa97-8915e1897326/in/a/b       pub proj→prog
        // ff/v1/7N152GxG2p/p/ca65f5ed-aea0-4a10-ac9a-2086b6af6700/out/b1/b1    pub broadcast
        // ff/v1/7N152GxG2p/p/23d79df8-183c-4104-aa97-8915e1897326/in/a/b       sub proj→prog
        // ff/v1/7N152GxG2p/p/+/out/b1/b1                                       sub broadcast
        // ff/v1/7N152GxG2p/a/aBcD3fGh1/p/+/out/b1/b1                           sub application broadcast
        const topicParts = (topic || '').split('/')
        const isApplicationScope = topicParts[3] === TOPIC_TYPE_APPLICATION
        if (isApplicationScope) {
            // remove `a/<application>` so the remaining parts align with a team scoped topic
            topicParts.splice(3, 2)
        }
        const projectOrDevice = topicParts[3] ? (topicParts[3] === 'd' ? 'd' : 'p') : null
        const isBroadcast = topicParts[5] ? topicParts[5] === 'out' : null
        // eslint-disable-next-line no-unused-vars
        const isDirectTarget = topicParts[5] ? topicParts[5] === 'in' : null
        const isCallResponse = topicParts[5] ? topicParts[5].startsWith('res') : null
        const result = {
            topicHeader: topicParts[0],
            topicVersion: topicParts[1],
            teamID: topicParts[2],
            type: projectOrDevice,
            scope: isApplicationScope ? SCOPE_APPLICATION : SCOPE_TEAM,
            applicationID: isApplicationScope ? (topic || '').split('/')[4] : undefined,
            projectID: topicParts[4],
            isBroadcast,
            isCallResponse,
            subTopic: topicParts.slice(6).join('/')
        }
        return result
    }

    /**
     * Build a project link topic
     * @param {object} node - the node the topic is for (`null` for a call response)
     * @param {string} projectOrDeviceId - the target/source instance id or `dev:<deviceId>` (or `all` for a broadcast listener)
     * @param {string} subTopic - the user topic
     * @param {boolean} broadcast - `true` if the topic is a broadcast topic
     * @param {string} [responseTopic] - the response prefix for a call response
     * @param {string} [applicationId] - for broadcast topics, the application to scope the broadcast to
     * @returns {string} the topic
     */
    function buildLinkTopic (node, projectOrDeviceId, subTopic, broadcast, responseTopic, applicationId) {
        // ↓ Useful for debugging ↓
        // console.log(`🔗 buildLinkTopic: for ${OWNER_TYPE} ${node?.ownId || ''} ${projectOrDeviceId} ${subTopic} ${broadcast} ${responseTopic}`)
        const topicParts = [TOPIC_HEADER, TOPIC_VERSION, RED.settings.flowforge.teamID]
        const broadcastType = applicationId ? [TOPIC_TYPE_APPLICATION, applicationId, TOPIC_TYPE_TEAM] : [TOPIC_TYPE_TEAM]
        if (!node || node.type === 'project link call') {
            topicParts.push('p')
            topicParts.push(projectOrDeviceId)
            if (responseTopic) {
                topicParts.push(responseTopic)
            } else {
                topicParts.push('in')
            }
        } else if (node.type === 'project link in') {
            if (broadcast && projectOrDeviceId === 'all') { // Listen for broadcast messages from all projects
                topicParts.push(...broadcastType)
                topicParts.push('+')
                topicParts.push('out')
                // e.g. SUB ff/v1/7N152GxG2p/p/+/out/a/b
                // e.g. SUB ff/v1/7N152GxG2p/a/APP-ID/p/+/out/a/b
            } else if (broadcast) { // Listen for broadcast messages from a specific project
                topicParts.push(...broadcastType)
                topicParts.push(projectOrDeviceId)
                topicParts.push('out')
                // e.g. SUB ff/v1/7N152GxG2p/p/SOURCE-PROJ-ID-aa97-8915e1897326/out/a/b
                // e.g. SUB ff/v1/7N152GxG2p/a/APP-ID/p/dev:<device-id>/out/a/b
            } else { // Receive messages sent to this instance
                topicParts.push('p')
                topicParts.push(node.ownId)
                topicParts.push('in')
                // e.g. SUB ff/v1/7N152GxG2p/p/PROJECT-OWN-ID-aa97-8915e1897326/in/a/b
            }
        } else if (node.type === 'project link out') {
            if (broadcast) {
                // publish to all (broadcast)
                topicParts.push(...broadcastType)
                topicParts.push(node.ownId)
                topicParts.push('out')
                // e.g. PUB topic ff/v1/7N152GxG2p/p/PROJECT-OWN-ID-aa97-8915e1897326/out/a/b
                // e.g. PUB ff/v1/7N152GxG2p/p/dev:<device-id>/out/a/b
                // e.g. PUB ff/v1/7N152GxG2p/a/APP-ID/p/dev:<device-id>/out/a/b
            } else {
                // publish to a specific project
                topicParts.push('p')
                topicParts.push(projectOrDeviceId)
                topicParts.push('in')
                // e.g. PUB ff/v1/7N152GxG2p/p/TARGET-PROJ-ID-aa97-8915e1897326/in/a/b
                // e.g. PUB ff/v1/7N152GxG2p/p/dev:<device-id>/in/a/b
            }
        }
        topicParts.push(subTopic)
        const topic = topicParts.join('/')
        // ↓ Useful for debugging ↓
        // console.log(`🔗 buildLinkTopic created topic: ${topic}`)
        return topic
    }
    // #endregion Helpers

    // mqtt encapsulation
    const mqtt = (function () {
        const allNodes = new Set()
        /** @type {MQTT.MqttClient} The Single MQTT client connection */
        let client
        /** @type {MQTT.MqttClient[]} An array to track and auto kill multiple client connections */
        const clients = []
        let connected = false
        let connecting = false
        let closing = false

        const connAck = {
            /** @type {MQTT.IConnackPacket.properties} */ properties: {},
            /** @type {MQTT.IConnackPacket.reasonCode} */ reasonCode: null,
            /** @type {MQTT.IConnackPacket.returnCode} */ returnCode: null
        }
        /** @type {Map<string,Set<object>>} */
        const topicCallbackMap = new Map()
        // let callback_detail_map = new Map()
        let clientListeners = []

        /**
         *
         * @param {string} topic
         * @param {Buffer} message
         * @param {MQTT.IPublishPacket} packet
         */
        function onMessage (topic, message, packet) {
            // console.log(`RECV ${topic}`)
            const subID = packet.properties?.subscriptionIdentifier
            let lookupTopic = topic
            if (subID === 1) {
                lookupTopic = '1:' + topic
            }
            const directCallbacks = topicCallbackMap.get(lookupTopic) // ff/v1/team-id/p/project-id/in/sub-topic

            let broadcastCallbacks
            let broadcastLookupTopic
            if (subID === 2) {
                const topicParts = (topic || '').split('/')
                // for an application scoped topic, the source is two segments further along
                const sourceIndex = topicParts[3] === TOPIC_TYPE_APPLICATION ? 6 : 4
                if (topicParts[sourceIndex + 1] === 'out') {
                    topicParts[sourceIndex] = '+' // ff/v1/team-id/p/+/out/sub-topic or ff/v1/team-id/a/app-id/p/+/out/sub-topic all sources
                    broadcastLookupTopic = topicParts.join('/')
                    broadcastCallbacks = topicCallbackMap.get('2:' + broadcastLookupTopic)
                }
            }

            // a call node with a dynamic topic listens for every response sent to it (`res[-id]/+/#`)
            let responseCallbacks
            const responseParts = (topic || '').split('/')
            if (responseParts[3] === 'p' && responseParts[5]?.startsWith('res')) {
                responseCallbacks = topicCallbackMap.get(responseParts.slice(0, 6).join('/') + '/+/#')
            }

            if ((!directCallbacks || !directCallbacks.size) && (!broadcastCallbacks || !broadcastCallbacks.size) && (!responseCallbacks || !responseCallbacks.size)) {
                return // no callbacks registered for this topic
            }

            // reconstitute the msg from the message
            let err, msg
            try {
                // a response to a call that sent functions gets them back, from the stash of that call only
                const isResponse = responseParts[3] === 'p' && responseParts[5]?.startsWith('res')
                const callEventId = isResponse ? packet.properties?.correlationData?.toString() : undefined
                const functionStash = callEventId ? callFunctionStashes.get(callEventId) : undefined
                msg = JSON.parse(message.toString(), jsonReviver)
                if (functionStash?.functions.size) {
                    restoreFunctions(msg, functionStash)
                }
                const linkTopic = parseLinkTopic(topic)
                msg.projectLink = {
                    ...msg.projectLink,
                    instanceId: packet.properties?.userProperties?._projectID || '',
                    projectId: packet.properties?.userProperties?._projectID || '',
                    applicationId: packet.properties?.userProperties?._applicationID || '',
                    topic: linkTopic.subTopic
                }
                if (linkTopic.isBroadcast) {
                    msg.projectLink.scope = linkTopic.scope
                }
                if (packet.properties?.userProperties?._deviceId) {
                    msg.projectLink.deviceId = packet.properties?.userProperties?._deviceId
                    msg.projectLink.deviceName = packet.properties?.userProperties?._deviceName || ''
                    msg.projectLink.deviceType = packet.properties?.userProperties?._deviceType || ''
                }
            } catch (error) {
                err = error
            }

            // call listeners
            directCallbacks && directCallbacks.forEach(cb => {
                cb && cb(err, topic, msg, packet)
            })
            broadcastCallbacks && broadcastCallbacks.forEach(cb => {
                cb && cb(err, topic, msg, packet)
            })
            responseCallbacks && responseCallbacks.forEach(cb => {
                cb && cb(err, topic, msg, packet)
            })
        }
        function onError (err) {
            RED.log.trace(`Project Link nodes connection error: ${err.message}`)
            allNodes.forEach(node => {
                try {
                    node.status({ fill: 'red', shape: 'dot', text: 'error' })
                } catch (err) { /* do nothing */ }
            })
        }
        function onConnect (/** @type {MQTT.IConnackPacket} */ packet) {
            checkAndContain() // check and contain multiple clients
            connAck.properties = packet.properties
            connAck.reasonCode = packet.reasonCode
            connAck.returnCode = packet.returnCode
            connected = true
            connecting = false
            closing = false
            RED.log.info('Project Link nodes connected')
            allNodes.forEach(node => {
                try {
                    node.status({ fill: 'green', shape: 'dot', text: 'connected' })
                } catch (error) { /* do nothing */ }
            })
            // the broker authenticates connections with FlowFuse, so it is likely reachable
            // again: retry any pending instances lookup now rather than wait for the timer
            lookupInstances()
            // Hosted instances are not given their application id in settings. Learn it now so
            // messages sent by any node carry it (`_applicationID`). Best effort: until this
            // completes, messages are sent without it, as they always were.
            if (!ownApplicationId) {
                getInstances().catch(_err => {})
            }
        }
        function onReconnect () {
            RED.log.info('Project Link nodes reconnecting')
            checkAndContain() // check and contain multiple clients
            allNodes.forEach(node => {
                try {
                    node.status({ fill: 'yellow', shape: 'dot', text: 'reconnecting' })
                } catch (error) { /* do nothing */ }
            })
        }
        // Broker Disconnect - V5 event
        function onDisconnect (packet) {
            // Emitted after receiving disconnect packet from broker. MQTT 5.0 feature.
            const rc = (packet && packet.properties && packet.reasonCode) || packet.reasonCode
            const rs = (packet && packet.properties && packet.properties.reasonString) || ''
            // eslint-disable-next-line no-unused-vars
            const details = {
                reasonCode: rc,
                reasonString: rs
            }
            checkAndContain() // check and contain multiple clients
            connected = false
            connecting = false
            closing = false
            RED.log.warn('Project Link nodes disconnected')
            allNodes.forEach(node => {
                try {
                    node.status({ fill: 'red', shape: 'dot', text: 'disconnected' })
                } catch (error) { /* do nothing */ }
            })
        }
        // Register disconnect handlers
        function onClose (err) {
            checkAndContain() // check and contain multiple clients
            if (err instanceof Error) {
                RED.log.trace(`Project link connection closed: ${err.message}`)
                allNodes.forEach(node => {
                    try {
                        node.status({ fill: 'red', shape: 'dot', text: 'error' })
                    } catch (error) { /* do nothing */ }
                })
            }
            if (connected) {
                connected = false
                closing = false
                if (err) {
                    return // status already updated to error above!
                }
                RED.log.info('Project Link nodes connection closed')
                allNodes.forEach(node => {
                    try {
                        node.status({ fill: 'gray', shape: 'dot', text: 'closed' })
                    } catch (error) { /* do nothing */ }
                })
            } else if (connecting) {
                connecting = false
                if (err) {
                    return // status already updated to error above!
                }
                RED.log.trace('Project Link nodes connect failed')
                allNodes.forEach(node => {
                    try {
                        node.status({ fill: 'red', shape: 'dot', text: 'connect failed' })
                    } catch (error) { /* do nothing */ }
                })
            }
        }

        /**
         * Add event handlers to the MQTT.js client and track them so that
         * we do not remove any handlers that the MQTT client uses internally.
         * Use `off` to remove handlers
         * @param {string} event The name of the event
         * @param {function} handler The handler for this event
         */
        const on = function (event, handler) {
            clientListeners.push({ event, handler })
            client.on(event, handler)
        }

        /**
         * Remove event handlers from the MQTT.js client & only the events
         * that we attached in `on`.
         * * If `event` is omitted, then all events matching `handler` are removed
         * * If `handler` is omitted, then all events named `event` are removed
         * * If both parameters are omitted, then all events are removed
         * @param {string} [event] The name of the event (optional)
         * @param {function} [handler] The handler for this event (optional)
         */
        const off = function (event, handler) {
            clientListeners = clientListeners.filter((l) => {
                if (event && event !== l.event) { return true }
                if (handler && handler !== l.handler) { return true }
                client && client.removeListener(l.event, l.handler)
                return false // found and removed, filter out this one
            })
        }

        /**
         * Check all clients and closes any that are NOT the current client (i.e. keeps a max of 1 client open at any time)
         * If the current client is closed/undefined, then any/all connections found in the clients array will be closed
         * Lastly, the clients array is re-synced to contain only the current client (if it exists)
         */
        function checkAndContain () {
            // There should only ever be one client, but due to async nature of
            // user operations, node-red on(...) events, mqtt auto reconnect,
            // network outages and other timing difficulties, it has proven possible to generate multiple clients.
            // Therefore, whenever we create a connection, we add it to the clients array (in the `connect()` function)
            // That way, we can proactively check all clients and close any that are not the current client
            // This is a low cost operation and will only be called when a connect/reconnect/disconnect callback is made
            for (let i = 0; i < clients.length; i++) {
                if (clients[i] && clients[i] !== client) {
                    if (client) {
                        // if we have a client, but this is not it, log the fact we caught a non-current client
                        RED.log.warn('Project link nodes: cleaning up non current client')
                    }
                    try {
                        clients[i].removeAllListeners()
                        clients[i].end(true)
                    } finally {
                        clients[i] = null
                    }
                }
            }
            // re-sync the clients array if required
            clients.length = 0
            if (client) {
                clients.push(client)
            }
        }
        return { // public interface
            subscribe (node, topic, options, callback) {
                if (!isValidSubscriptionTopic(topic)) {
                    return Promise.reject(new Error('Invalid topic'))
                }

                // generate a lookup based on the subscriptionId + : + topic
                let lookupTopic = topic
                // Check for a shared subscription - in which case, need to strip
                // off the $share/<id>/ as the received messages won't have that
                // in their topic
                if (lookupTopic.startsWith('$share')) {
                    lookupTopic = lookupTopic.split('/').slice(2).join('/')
                }
                const subID = [null, 1, 2][node.subscriptionIdentifier]
                if (subID) {
                    lookupTopic = subID + ':' + lookupTopic
                }

                /** @type {Set} */
                let callbacks = topicCallbackMap.get(lookupTopic)
                const topicExists = !!callbacks
                callbacks = callbacks || new Set()
                topicCallbackMap.set(lookupTopic, callbacks)
                callbacks.add(callback)
                if (topicExists) {
                    return Promise.resolve()
                }
                /** @type {MQTT.IClientSubscribeOptions} */
                const subOptions = Object.assign({}, options)
                subOptions.qos = subOptions.qos == null ? 2 : subOptions.qos
                subOptions.properties = Object.assign({}, options.properties)
                subOptions.properties.userProperties = subOptions.properties.userProperties || {}
                subOptions.properties.userProperties._projectID = RED.settings.flowforge.projectID || ''
                subOptions.properties.userProperties._applicationID = ownApplicationId
                if (OWNER_TYPE === 'application') {
                    subOptions.properties.userProperties._deviceID = process.env.FF_DEVICE_ID || ''
                }
                subOptions.properties.userProperties._nodeID = node.id
                subOptions.properties.userProperties._ts = Date.now()
                if (subID) {
                    subOptions.properties.subscriptionIdentifier = subID
                }
                const subscribePromise = function (topic, subOptions) {
                    return new Promise((resolve, reject) => {
                        if (!client) {
                            return reject(new Error('client not initialised')) // if the client is not initialised, cannot subscribe!
                        }
                        try {
                            // console.log(`SUB ${topic}`)
                            client.subscribe(topic, subOptions, (err, granted) => {
                                if (err?.code >= 128 || granted?.some(g => g.qos >= 128)) {
                                    // the broker refused the subscription. This can happen when the
                                    // FlowFuse platform does not support the selected option
                                    reject(new Error('Subscription not permitted by the FlowFuse platform'))
                                } else if (err) {
                                    reject(err)
                                } else {
                                    resolve(true)
                                }
                            })
                        } catch (error) {
                            reject(error)
                        }
                    })
                }
                return subscribePromise(topic, subOptions)
            },
            unsubscribe (node, topic, callback) {
                // generate a lookup based on the subscriptionId + : + topic
                let lookupTopic = topic
                // shared subscriptions are registered without the $share/<id>/ prefix (see subscribe)
                if (lookupTopic.startsWith('$share')) {
                    lookupTopic = lookupTopic.split('/').slice(2).join('/')
                }
                const subID = [null, 1, 2][node.subscriptionIdentifier]
                if (subID) {
                    lookupTopic = subID + ':' + lookupTopic
                }
                /** @type {Set} */
                const callbacks = topicCallbackMap.get(lookupTopic)
                if (!callbacks) {
                    return Promise.resolve()
                }
                if (callback) {
                    callbacks.delete(callback) // delete 1
                } else {
                    callbacks.clear() // delete all
                }
                if (callbacks.size === 0) {
                    topicCallbackMap.delete(lookupTopic)
                } else {
                    return Promise.resolve() // callbacks still exist, don't unsubscribe
                }
                const unsubscribePromise = function (topic) {
                    return new Promise((resolve, reject) => {
                        if (!client) {
                            return resolve() // if the client is not initialised, there are no subscriptions!
                        }
                        try {
                            client.unsubscribe(topic)
                            resolve()
                        } catch (error) {
                            reject(error)
                        }
                    })
                }
                return unsubscribePromise(topic)
            },
            publish (node, topic, msg, options, functionStash) {
                options = options || {}
                if (!isValidPublishTopic(topic)) {
                    throw new Error('Invalid topic')
                }
                /** @type {MQTT.IClientPublishOptions} */
                const pubOptions = Object.assign({}, options)
                pubOptions.qos = pubOptions.qos == null ? 2 : pubOptions.qos
                pubOptions.properties = Object.assign({}, options.properties)
                pubOptions.properties.userProperties = pubOptions.properties.userProperties || {}
                pubOptions.properties.userProperties._projectID = RED.settings.flowforge.projectID || ''
                pubOptions.properties.userProperties._applicationID = ownApplicationId
                if (process.env.FF_DEVICE_ID) {
                    pubOptions.properties.userProperties._deviceId = process.env.FF_DEVICE_ID
                    pubOptions.properties.userProperties._deviceName = process.env.FF_DEVICE_NAME || ''
                    pubOptions.properties.userProperties._deviceType = process.env.FF_DEVICE_TYPE || ''
                }
                pubOptions.properties.userProperties._nodeID = node.id
                pubOptions.properties.userProperties._publishTime = Date.now()
                pubOptions.properties.contentType = 'application/json'
                const publishPromise = function (topic, message, pubOptions) {
                    return new Promise((resolve, reject) => {
                        if (!client) {
                            return reject(new Error('client not initialised')) // if the client is not initialised, cannot publish!
                        }
                        try {
                            client.publish(topic, message, pubOptions, (err, packet) => {
                                if (err) {
                                    reject(err)
                                } else {
                                    resolve(packet)
                                }
                            })
                        } catch (error) {
                            reject(error)
                        }
                    })
                }
                const message = JSON.stringify(msg, createJsonReplacer(functionStash))
                return publishPromise(topic, message, pubOptions)
            },
            connect (options) {
                if (client && (connected || connecting)) {
                    return true
                }
                try {
                    connected = false
                    connecting = true
                    off() // close existing event handlers to be safe from duplicates (re-wired after connection issued)

                    if (client) {
                        // if client is something, force it to end unconditionally
                        RED.log.trace('force end() project node client before new connect')
                        try {
                            client.removeAllListeners()
                            client.end(true)
                        } finally {
                            client = null
                        }
                    }

                    /** @type {MQTT.IClientOptions} */
                    const defaultOptions = {
                        protocolVersion: 5,
                        clean: false,
                        reconnectPeriod: RED.settings.mqttReconnectTime || crypto.randomInt(3000, 7000),
                        properties: {
                            // Allow the broker to keep the session alive for 2 minutes after
                            // a disconnect. This ensures short-connectivity blips do not lead to
                            // inbound message loss.
                            sessionExpiryInterval: 120,
                            requestResponseInformation: true,
                            requestProblemInformation: true,
                            userProperties: {
                                project: RED.settings.flowforge.projectID || '',
                                application: RED.settings.flowforge.applicationID || ''
                            }
                        }
                    }
                    options = Object.assign({}, defaultOptions, options)

                    // ensure keepalive is set (defaults to sub 60s to avoid timeout in load balancer)
                    options.keepalive = options.keepalive || 45

                    if (RED.settings.flowforge.projectLink.broker.clientId) {
                        options.clientId = RED.settings.flowforge.projectLink.broker.clientId
                    } else {
                        // If no clientId specified, use 'username' with ':n' appended.
                        // This ensures uniqueness between this and the launcher/device's own
                        // client connection.
                        options.clientId = RED.settings.flowforge.projectLink.broker.username + ':n'
                        if (RED.settings.flowforge.projectLink.useSharedSubscriptions) {
                            // In HA mode - append the haInstanceId to ensure uniqueness
                            options.clientId += `:${haInstanceId}`
                        }
                    }
                    if (RED.settings.flowforge.projectLink.broker.username) {
                        options.username = RED.settings.flowforge.projectLink.broker.username
                    }
                    if (RED.settings.flowforge.projectLink.broker.password) {
                        options.password = RED.settings.flowforge.projectLink.broker.password
                    }
                    connAck.properties = null
                    connAck.reasonCode = null
                    connAck.returnCode = null

                    connecting = true
                    // Why the broker URL is not passed to mqtt.js:
                    // - mqtt.js parses it with `url.parse`, which removes the square brackets of an ipv6 hostname,
                    //   so `ws://[::1]:8883` becomes the invalid URL `ws://::1:8883`
                    // - mqtt.js v5 ignores a parsed URL object when options are also given, and connects to `mqtt://localhost:1883`
                    // Instead, the URL is parsed here with `new URL` (which keeps the brackets) and passed to mqtt.js as options.
                    // SEE: https://github.com/mqttjs/MQTT.js/issues/1569
                    const brokerURL = RED.settings.flowforge.projectLink.broker.url || 'mqtt://localhost:1883'
                    const brokerAddress = new URL(brokerURL)
                    const protocol = brokerAddress.protocol.replace(/:$/, '')
                    const host = brokerAddress.hostname
                    const connectOptions = {
                        protocol,
                        // ws/wss build a URL from the hostname, so an ipv6 address keeps its brackets.
                        // mqtt/mqtts pass the hostname to `net`/`tls`, which need the address without brackets
                        // (`[::1]` is looked up as a DNS name and fails, and would be sent as the TLS servername)
                        hostname: protocol.startsWith('ws') || !host.startsWith('[') ? host : host.slice(1, -1),
                        port: brokerAddress.port ? Number(brokerAddress.port) : undefined, // mqtt.js uses the protocol's default port when not set
                        path: brokerAddress.pathname + brokerAddress.search
                    }

                    // wsOptions.agent is expected to be an HTTP or HTTPS agent based on the request protocol
                    if (process.env.all_proxy || process.env.http_proxy || process.env.https_proxy) {
                        options.wsOptions = {
                            agent: utils.getWSProxyAgent(brokerURL)
                        }
                    }

                    const mqttOptions = Object.assign({}, connectOptions, options)
                    client = MQTT.connect(mqttOptions)
                    clients.push(client) // add to clients array for containment and auto cleanup of multiple clients
                    on('connect', onConnect)
                    on('error', onError)
                    on('close', onClose)
                    on('disconnect', onDisconnect)
                    on('reconnect', onReconnect)
                    on('message', onMessage)
                    return true
                } catch (error) {
                    onClose(error)
                }
            },
            disconnect (done) {
                const _callback = function (err) {
                    connecting = false
                    connected = false
                    closing = false
                    if (err) {
                        RED.log.warn(`Project Link nodes disconnect error: ${err.message}`)
                    }
                    // By this point, the client will mostly likely have been ended cleanly
                    // however, there is no harm in forcing it to end here and so far, this
                    // solves the majority of multiple connect/disconnect issues witnessed.
                    if (client) {
                        try {
                            client.removeAllListeners()
                            client.end(true) // force end, most likely already ended (cleanly)
                        } catch (_err) {
                            // do nothing
                        }
                    }
                    done && typeof done === 'function' && done(err)
                }
                if (!client) { return _callback() }
                const waitEnd = (client, ms) => {
                    return new Promise((resolve, reject) => {
                        closing = true
                        if (!client) {
                            resolve()
                        } else {
                            const t = setTimeout(() => {
                                if (!connected) {
                                    resolve()
                                } else {
                                    reject(new Error('timeout waiting for client clean end'))
                                }
                            }, ms)
                            client.end((err) => {
                                clearTimeout(t)
                                if (err) {
                                    reject(err)
                                } else {
                                    resolve()
                                }
                            })
                        }
                    })
                }

                waitEnd(client, 2000).then(() => {
                    _callback()
                }).catch((_e) => {
                    _callback(_e)
                })
            },
            close (done) {
                topicCallbackMap.forEach(callbacks => {
                    callbacks.clear()
                })
                topicCallbackMap.clear()
                allNodes.forEach(n => {
                    allNodes.delete(n)
                })
                mqtt.disconnect((err) => {
                    off()
                    client = null
                    checkAndContain()
                    done(err)
                })
            },
            registerStatus (node) {
                allNodes.add(node)
            },
            deregisterStatus (node) {
                allNodes.delete(node)
            },
            get connected () {
                return client ? connected : false
            },
            get closing () {
                return closing
            },
            get hasSubscriptions () {
                if (topicCallbackMap.size) {
                    for (const set of topicCallbackMap) {
                        if (set.length) {
                            return true
                        }
                    }
                }
                return false
            }
        }
    })()

    // Project Link In Node
    function ProjectLinkInNode (n) {
        RED.nodes.createNode(this, n)
        const node = this
        node.ownId = OWNER_TYPE === 'application' ? 'dev:' + process.env.FF_DEVICE_ID : RED.settings.flowforge.projectID
        node.project = n.project
        node.topicType = n.topicType || TOPIC_TYPE_STATIC
        node.topicValue = n.topic
        node.subTopic = n.topic
        // application broadcast listeners are saved as `broadcast: 'application'` so older versions of
        // these nodes (which ignore `scope`) do not listen for team broadcasts instead
        node.broadcast = n.broadcast === true || n.broadcast === 'true' || n.broadcast === BROADCAST_APPLICATION
        node.scope = (node.broadcast && (n.scope === SCOPE_APPLICATION || n.broadcast === BROADCAST_APPLICATION)) ? SCOPE_APPLICATION : SCOPE_TEAM
        node.subscriptionIdentifier = (node.broadcast && n.project === 'all') ? 2 : 1
        // the subscription is made when the node starts, so the topic can only be read from the environment
        let topicError = null
        if (node.topicType !== TOPIC_TYPE_STATIC) {
            try {
                if (node.topicType !== TOPIC_TYPE_ENV) {
                    throw new Error(`Invalid topic: a ${node.topicType} topic cannot be used to receive messages`)
                }
                node.subTopic = resolveTopic(node, null, isValidSubscriptionTopic)
            } catch (err) {
                topicError = err
            }
        }
        if (node.scope === SCOPE_TEAM && !topicError) {
            node.topic = buildLinkTopic(node, node.project, node.subTopic, node.broadcast)
        }

        let configOk = true
        if (featureEnabled === false) {
            configOk = false
            node.status({ fill: 'red', shape: 'dot', text: 'feature not available' })
            node.warn('Project Link feature is not available for your current Team.')
        } else if (topicError) {
            configOk = false
            node.status({ fill: 'red', shape: 'dot', text: 'invalid topic' })
            node.error(topicError.message)
        } else {
            mqtt.connect()
            mqtt.registerStatus(node)
            if (mqtt.connected) {
                node.status({ fill: 'green', shape: 'dot', text: 'connected' })
            }
        }

        /** @type {MQTT.OnMessageCallback} */
        const onSub = function (err, topic, msg, _packet) {
            const t = parseLinkTopic(topic)
            // ensure topic matches
            if (node.subTopic !== t.subTopic) {
                node.warn(`Expected topic ${node.subTopic}, received ${t.subTopic}`)
                return
            }
            // check for error in processing the payload+packet → msg
            if (err) {
                node.error(err, msg)
                return
            }
            node.receive(msg)
        }
        // to my inbox
        // * this project in           ff/v1/7N152GxG2p/p/ca65f5ed-aea0-4a10-ac9a-2086b6af6700/in/b1/b1     sub proj→prog
        // * this device in            ff/v1/7N152GxG2p/p/dev:<device-id>/in/b1/b1                          sub proj→dev
        // team broadcasts
        // * specific project out      ff/v1/7N152GxG2p/p/ca65f5ed-aea0-4a10-ac9a-2086b6af6700/out/b1/b1    sub broadcast
        // * +any project/device+ out  ff/v1/7N152GxG2p/p/+/out/b1/b1                                       sub broadcast
        // application broadcasts
        // * specific project out      ff/v1/7N152GxG2p/a/APP-ID/p/ca65f5ed-aea0-4a10-ac9a-2086b6af6700/out/b1/b1
        // * +any project/device+ out  ff/v1/7N152GxG2p/a/APP-ID/p/+/out/b1/b1
        let subscribedTopic = null
        let stopWaitingForApplicationId = null
        let stopCheckingSource = null
        const subscribe = function () {
            subscribedTopic = node.topic
            if (RED.settings.flowforge.projectLink.useSharedSubscriptions) {
                subscribedTopic = `$share/${RED.settings.flowforge.projectID}/${node.topic}`
            }
            // ↓ Useful for debugging ↓
            // console.log(`🔗 LINK-IN SUB ${subscribedTopic}`)
            return mqtt.subscribe(node, subscribedTopic, { qos: 2 }, onSub)
        }
        if (configOk) {
            if (node.scope === SCOPE_APPLICATION) {
                // application scoped topics need the id of this instance's application
                let warned = false
                stopWaitingForApplicationId = waitForApplicationId({
                    resolve: applicationId => {
                        stopWaitingForApplicationId = null
                        if (warned) {
                            // restore the connection status hidden while waiting
                            mqtt.registerStatus(node)
                            node.status(mqtt.connected ? { fill: 'green', shape: 'dot', text: 'connected' } : {})
                        }
                        node.topic = buildLinkTopic(node, node.project, node.subTopic, node.broadcast, null, applicationId)
                        subscribe().catch(err => {
                            node.status({ fill: 'red', shape: 'dot', text: 'subscribe error' })
                            node.error(err)
                        })
                        validateSource()
                    },
                    reject: err => {
                        stopWaitingForApplicationId = null
                        node.status({ fill: 'red', shape: 'dot', text: 'subscribe error' })
                        node.error(err)
                    },
                    waiting: err => {
                        if (!warned) {
                            warned = true
                            mqtt.deregisterStatus(node) // keep the waiting status until the application is known
                            node.status({ fill: 'yellow', shape: 'ring', text: 'waiting for FlowFuse' })
                            // connection errors (e.g. ECONNREFUSED to `localhost`) can have an empty message
                            node.warn(`Unable to get this instance's application from FlowFuse, will keep retrying: ${err.message || err.code || 'unknown error'}`)
                        }
                    }
                })
            } else {
                subscribe()
                    .then(_result => {})
                    .catch(err => {
                        node.status({ fill: 'red', shape: 'dot', text: 'subscribe error' })
                        node.error(err)
                    })
            }

            // check the project exists in the platform when broadcasting messages to a specific project
            // (for application scope this is done once the application is known)
            if (node.scope === SCOPE_TEAM) {
                validateSource()
            }

            this.on('input', function (msg, send, done) {
                send(msg)
                done()
            })
        }
        function validateSource () {
            if (node.broadcast === true && node.project !== 'all') {
                stopCheckingSource = checkTarget(node, 'source', 'invalid source', data => {
                    // Check if the current project exists in the instances list
                    const source = data.instances && data.instances.find(p => p.id === node.project)
                    if (!source) {
                        if (data.supportsApplications) {
                            return `Selected source '${node.project}' not found in FlowFuse. Listening to a specific source only works for instances in this team.`
                        }
                        return `Selected source '${node.project}' not found in FlowFuse. Listening to a specific source only works for hosted instances in this team: to receive from remote instances, listen for broadcasts instead.`
                    }
                    if (node.scope === SCOPE_APPLICATION && data.supportsApplications && source.applicationId !== ownApplicationId) {
                        return `Selected source '${source.name}' is not in this application. Application broadcasts can only be received from instances in the same application.`
                    }
                })
            }
        }
        node.on('close', function (done) {
            if (stopWaitingForApplicationId) {
                stopWaitingForApplicationId()
                stopWaitingForApplicationId = null
            }
            if (stopCheckingSource) {
                stopCheckingSource()
                stopCheckingSource = null
            }
            const unsubscribe = subscribedTopic ? mqtt.unsubscribe(node, subscribedTopic, onSub) : Promise.resolve()
            unsubscribe
                .then(() => {})
                .catch(_err => {})
                .finally(() => {
                    mqtt.deregisterStatus(node)
                    if (!mqtt.hasSubscriptions && !mqtt.closing) {
                        mqtt.close(done)
                    } else {
                        done()
                    }
                })
        })
    }
    RED.nodes.registerType('project link in', ProjectLinkInNode, {
        settings: {
            projectLinkInNode_ownerType: {
                value: OWNER_TYPE,
                exportable: true
            }
        }
    })

    // Project Link Out Node
    function ProjectLinkOutNode (n) {
        RED.nodes.createNode(this, n)
        const node = this
        node.ownId = OWNER_TYPE === 'application' ? 'dev:' + process.env.FF_DEVICE_ID : RED.settings.flowforge.projectID
        node.project = n.project
        node.targetType = n.targetType || TARGET_TYPE_STATIC
        node.targetValue = n.targetValue
        node.topicType = n.topicType || TOPIC_TYPE_STATIC
        node.topicValue = n.topic
        node.subTopic = n.topic
        node.mode = n.mode || 'link'
        // application broadcasts are saved as `broadcast: 'application'` so older versions of
        // these nodes (which ignore `scope`) send nothing rather than a team broadcast
        node.broadcast = n.broadcast === true || n.broadcast === 'true' || n.broadcast === BROADCAST_APPLICATION
        node.scope = (node.broadcast && (n.scope === SCOPE_APPLICATION || n.broadcast === BROADCAST_APPLICATION)) ? SCOPE_APPLICATION : SCOPE_TEAM
        if (featureEnabled === false) {
            node.status({ fill: 'red', shape: 'dot', text: 'feature not available' })
            node.warn('Project Link feature is not available for your current Team.')
        } else {
            mqtt.connect()
            mqtt.registerStatus(node)
            if (mqtt.connected) {
                node.status({ fill: 'green', shape: 'dot', text: 'connected' })
            }
        }

        // When the out node is set to link mode and is targeting a specific project,
        // we should check the target exists in the platform
        let stopCheckingTarget = null
        if (node.mode === 'link' && node.broadcast === false && node.targetType === TARGET_TYPE_STATIC) {
            stopCheckingTarget = checkTarget(node, 'target', 'invalid target', data => {
                // Check if the current project exists in the instances list
                const projectExists = data.instances && data.instances.some(p => p.id === node.project)
                if (!projectExists) {
                    if (data.supportsApplications) {
                        return `Selected target '${node.project}' not found in FlowFuse. Sending to a specific target only works for instances in this team.`
                    }
                    return `Selected target '${node.project}' not found in FlowFuse. Sending to a specific target only works for hosted instances in this team: to reach remote instances, broadcast on a topic instead.`
                }
            })
        }

        // application broadcasts need the id of this instance's application. Learn it at start
        // (retrying until FlowFuse answers) so sending does not depend on the platform
        let stopWaitingForApplicationId = null
        let applicationError = null
        if (featureEnabled !== false && node.mode === 'link' && node.scope === SCOPE_APPLICATION) {
            let warned = false
            const restoreStatus = () => {
                if (warned) {
                    // restore the connection status hidden while waiting
                    warned = false
                    mqtt.registerStatus(node)
                    node.status(mqtt.connected ? { fill: 'green', shape: 'dot', text: 'connected' } : {})
                }
            }
            stopWaitingForApplicationId = waitForApplicationId({
                resolve: () => {
                    stopWaitingForApplicationId = null
                    restoreStatus()
                },
                reject: err => {
                    stopWaitingForApplicationId = null
                    applicationError = err // FlowFuse answered, so this will not change: sends use this reason
                    mqtt.deregisterStatus(node)
                    node.status({ fill: 'red', shape: 'dot', text: 'not supported' })
                    node.error(err)
                },
                waiting: err => {
                    if (!warned) {
                        warned = true
                        mqtt.deregisterStatus(node) // keep the waiting status until the application is known
                        node.status({ fill: 'yellow', shape: 'ring', text: 'waiting for FlowFuse' })
                        // connection errors (e.g. ECONNREFUSED to `localhost`) can have an empty message
                        node.warn(`Unable to get this instance's application from FlowFuse, will keep retrying: ${err.message || err.code || 'unknown error'}`)
                    }
                }
            })
        }

        node.on('input', async function (msg, _send, done) {
            if (featureEnabled === false) {
                done()
                return
            }
            try {
                if (node.mode === 'return') {
                    if (msg.projectLink?.callStack?.length > 0) {
                        /** @type {MessageEvent} */
                        const messageEvent = msg.projectLink.callStack.pop()
                        const targetId = messageEvent.project || `dev:${messageEvent.device}`
                        if (messageEvent && targetId && messageEvent.topic && messageEvent.eventId) {
                            const responseTopic = buildLinkTopic(null, targetId, messageEvent.topic, node.broadcast, messageEvent.response || 'res')
                            const properties = {
                                correlationData: messageEvent.eventId
                            }
                            // ↓ Useful for debugging ↓
                            // console.log(`🔗 LINK-OUT RETURN PUB ${responseTopic}`)
                            await mqtt.publish(node, responseTopic, msg, { properties })
                        } else {
                            node.warn('Project Link Source not valid')
                        }
                    } else {
                        node.warn('Project Link Source missing')
                    }
                    done()
                } else if (node.mode === 'link') {
                    // known from start up. Sending never starts a request, but a message sent
                    // while the start up lookup is running waits for it to finish
                    if (node.scope === SCOPE_APPLICATION && applicationError) {
                        throw applicationError
                    }
                    if (node.scope === SCOPE_APPLICATION && (!ownApplicationId || !supportsApplications)) {
                        // null when no lookup is running & awaiting a null is a no-op (safely ignored)
                        // getOwnApplicationId below throws if the application is still unknown
                        await instancesLookup
                    }
                    const applicationId = node.scope === SCOPE_APPLICATION ? getOwnApplicationId() : null
                    const project = (!node.broadcast && node.targetType !== TARGET_TYPE_STATIC) ? resolveTarget(node, msg) : node.project
                    const subTopic = node.topicType === TOPIC_TYPE_STATIC ? node.subTopic : resolveTopic(node, msg, isValidPublishTopic)
                    const topic = buildLinkTopic(node, project, subTopic, node.broadcast, null, applicationId)
                    // ↓ Useful for debugging ↓
                    // console.log(`🔗 LINK-OUT PUB ${topic}`)
                    await mqtt.publish(node, topic, msg)
                    done()
                }
            } catch (error) {
                done(error)
            }
        })
        node.on('close', function (done) {
            if (stopCheckingTarget) {
                stopCheckingTarget()
                stopCheckingTarget = null
            }
            if (stopWaitingForApplicationId) {
                stopWaitingForApplicationId()
                stopWaitingForApplicationId = null
            }
            try {
                if (!mqtt.hasSubscriptions && !mqtt.closing) {
                    mqtt.close(done)
                } else {
                    done()
                }
            } finally {
                mqtt.deregisterStatus(node)
            }
        })
    }
    RED.nodes.registerType('project link out', ProjectLinkOutNode)

    // Project Link Call Node
    function ProjectLinkCallNode (n) {
        RED.nodes.createNode(this, n)
        const node = this
        node.ownId = OWNER_TYPE === 'application' ? 'dev:' + process.env.FF_DEVICE_ID : RED.settings.flowforge.projectID
        node.project = n.project
        node.targetType = n.targetType || TARGET_TYPE_STATIC
        node.targetValue = n.targetValue
        node.topicType = n.topicType || TOPIC_TYPE_STATIC
        node.topicValue = n.topic
        node.subTopic = n.topic
        const isDynamicTarget = node.targetType !== TARGET_TYPE_STATIC
        const isDynamicTopic = node.topicType !== TOPIC_TYPE_STATIC
        // the topic of a dynamic target or topic is built per message
        node.topic = (isDynamicTarget || isDynamicTopic) ? null : buildLinkTopic(node, node.project, node.subTopic, false)

        if (RED.settings.flowforge.projectLink.useSharedSubscriptions) {
            node.responseTopicPrefix = `res-${crypto.randomBytes(4).toString('hex')}`
        } else {
            node.responseTopicPrefix = 'res'
        }
        // a dynamic topic is not known until a message arrives, so listen for every response sent to this node and
        // match each to its call using the correlation data. A static topic is listened for exactly
        node.responseTopic = buildLinkTopic(node, node.ownId, isDynamicTopic ? '+/#' : node.subTopic, false, node.responseTopicPrefix)
        // node.responseTopic = buildLinkTopic(node, RED.settings.flowforge.projectID, node.subTopic, false, node.responseTopicPrefix)
        let timeout = parseFloat(n.timeout || '30') * 1000
        if (isNaN(timeout)) {
            timeout = 30000
        }
        /** @type {MessageEvents} */
        const messageEvents = {}
        let stopCheckingTarget = null

        function onSub (err, topic, msg, packet) {
            const t = parseLinkTopic(topic)
            const eventId = packet?.properties?.correlationData?.toString()
            // ensure topic matches. A dynamic topic listens for every response sent to this instance,
            // so only handle the response to a call made by this node, on the topic it was made on
            if (isDynamicTopic ? messageEvents[eventId]?.subTopic !== t.subTopic : node.subTopic !== t.subTopic) {
                return
            }
            // check for error in processing the payload+packet → msg
            if (err) {
                node.error(err, msg)
                return
            }
            if (eventId && messageEvents[eventId]) {
                node.returnLinkMessage(eventId, msg)
            }
        }
        if (featureEnabled === false) {
            node.status({ fill: 'red', shape: 'dot', text: 'feature not available' })
            node.warn('Project Link feature is not available for your current Team.')
        } else {
            mqtt.connect()
            mqtt.registerStatus(node)
            if (mqtt.connected) {
                node.status({ fill: 'green', shape: 'dot', text: 'connected' })
            }
            // ↓ Useful for debugging ↓
            // console.log(`🔗 LINK-CALL responseTopic SUB ${node.responseTopic}`)
            mqtt.subscribe(node, node.responseTopic, { qos: 2 }, onSub)
                .then(_result => {})
                .catch(err => {
                    node.status({ fill: 'red', shape: 'dot', text: 'subscribe error' })
                    node.error(err)
                })

            if (!isDynamicTarget) {
                stopCheckingTarget = checkTarget(node, 'target', 'invalid target', data => {
                    // Check if the current project exists in the instances list
                    const target = data.instances && data.instances.find(p => p.id === node.project)
                    node.targetName = target?.name
                    if (!target) {
                        if (data.supportsApplications) {
                            return `Selected target '${node.project}' not found in FlowFuse. A call can only target an instance in this team.`
                        }
                        return `Selected target '${node.project}' not found in FlowFuse. A call can only target a hosted instance in this team: a remote instance can make calls, but cannot receive them.`
                    }
                })
            }
        }

        node.on('input', async function (msg, send, done) {
            try {
                if (featureEnabled === false) {
                    done()
                    return
                }
                let topic = node.topic
                let targetId = node.project
                const subTopic = isDynamicTopic ? resolveTopic(node, msg, isValidPublishTopic) : node.subTopic
                if (isDynamicTarget) {
                    targetId = resolveTarget(node, msg)
                }
                if (isDynamicTarget || isDynamicTopic) {
                    topic = buildLinkTopic(node, targetId, subTopic, false)
                }
                const eventId = crypto.randomBytes(14).toString('hex')
                // registered before publishing: the response can arrive before the publish has completed
                const functionStash = createFunctionStash(eventId)
                callFunctionStashes.set(eventId, functionStash)
                /** @type {MessageEvent} */
                const messageEvent = {
                    eventId,
                    node: node.id,
                    project: RED.settings.flowforge.projectID,
                    instance: RED.settings.flowforge.instanceID,
                    application: ownApplicationId,
                    topic: subTopic,
                    response: node.responseTopicPrefix,
                    ts: Date.now()
                }
                if (process.env.FF_DEVICE_ID) {
                    messageEvent.device = process.env.FF_DEVICE_ID
                }
                /** @type {MessageEvents} */
                messageEvents[eventId] = {
                    ...messageEvent,
                    msg: RED.util.cloneMessage(msg),
                    topic,
                    subTopic,
                    targetId,
                    responseTopic: node.responseTopic,
                    send,
                    done,
                    timeout: setTimeout(function () {
                        timeoutMessage(eventId)
                    }, timeout)
                }
                if (!msg.projectLink) {
                    msg.projectLink = {
                        callStack: []
                    }
                }
                msg.projectLink.callStack = msg.projectLink.callStack || []
                msg.projectLink.callStack.push(messageEvent)

                if (msg.res?._res?.constructor?.name === 'ServerResponse' && msg.req?.constructor?.name === 'IncomingMessage') {
                    // this msg is a HTTP IncomingMessage object - strip out the circular references
                    delete msg.req
                    delete msg.res
                    msg.res = `RES:${eventId}` // this is a special temporary value that will be cross-checked and the original value restored in returnLinkMessage
                    msg.req = `REQ:${eventId}` // this is a special temporary value that will be cross-checked and the original value restored in returnLinkMessage
                }

                const options = {
                    properties: {
                        correlationData: eventId
                    }
                }
                // ↓ Useful for debugging ↓
                // console.log(`🔗 LINK-CALL PUB ${node.topic}`)
                await mqtt.publish(node, topic, msg, options, functionStash)
            } catch (error) {
                done(error)
            }
        })

        node.on('close', function (done) {
            if (stopCheckingTarget) {
                stopCheckingTarget()
                stopCheckingTarget = null
            }
            // only remove this node's callback: call nodes with a dynamic topic share one subscription
            mqtt.unsubscribe(node, node.responseTopic, onSub)
                .then(() => {})
                .catch(_err => {})
                .finally(() => {
                    mqtt.deregisterStatus(node)
                    if (!mqtt.hasSubscriptions && !mqtt.closing) {
                        mqtt.close(done)
                    } else {
                        done()
                    }
                })
        })

        node.returnLinkMessage = function (eventId, msg) {
            try {
                if (msg.projectLink?.callStack?.length === 0) {
                    delete msg.projectLink.callStack
                }
                const messageEvent = messageEvents[eventId]
                if (messageEvent) {
                    if (msg.res === `RES:${eventId}` && msg.req === `REQ:${eventId}`) {
                        // this msg is a HTTP In msg & its req/res was temporarily detached for transmission over
                        // the link - reattach the original req/res
                        msg.req = messageEvent.msg.req
                        msg.res = messageEvent.msg.res
                    }
                    messageEvent.send(msg)
                    clearTimeout(messageEvent.timeout)
                    delete messageEvents[eventId]
                    callFunctionStashes.delete(eventId)
                    messageEvent.done()
                } else {
                    node.send(msg)
                }
            } catch (error) {
                node.error(error, msg)
            }
        }

        function timeoutMessage (eventId) {
            const messageEvent = messageEvents[eventId]
            if (messageEvent) {
                delete messageEvents[eventId]
                callFunctionStashes.delete(eventId)
                const seconds = Math.round(timeout / 100) / 10
                const target = node.targetName ? `'${node.targetName}'` : `instance ${messageEvent.targetId}`
                node.error(`timeout after ${seconds}s waiting for a response from ${target} on topic '${messageEvent.subTopic}'. Check that the target instance is running and has a 'project link in' node listening on that topic.`, messageEvent.msg)
            }
        }
    }
    RED.nodes.registerType('project link call', ProjectLinkCallNode)

    // Endpoint for querying list of projects in node UI
    RED.httpAdmin.get('/nr-project-link/projects', RED.auth.needsPermission('flows.write'), async function (_req, res) {
        try {
            const list = await getInstances(0) // get fresh list of projects
            // ↓ Useful for debugging ↓
            // console.log(`🔗 LINK-PROJECTS LIST ${list.count} projects`)
            res.json({
                ...list,
                ownId: OWNER_TYPE === 'application' ? 'dev:' + process.env.FF_DEVICE_ID : RED.settings.flowforge.projectID,
                ownApplicationId
            })
        } catch (err) {
            res.sendStatus(500)
        }
    })
}

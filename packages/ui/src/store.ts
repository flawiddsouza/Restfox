import { resolveEnvironmentForRequest, type RequestEnvironment } from '@/utils/environment'
import type { ResolutionMode, ResolutionOptions } from '@/global'
import { markRaw, toRaw } from 'vue'
import { ActionContext, createStore } from 'vuex'
import { nanoid } from 'nanoid'
import {
    copyRequestForSend,
    toTree,
    flattenTree,
    handleRequest,
    filterTree,
    addSortOrderToTree,
    sortTree,
    removeFromTree,
    getChildIds,
    findItemInTreeById,
    generateNewIdsForTreeItemChildren,
    isFirstIdIndirectOrDirectParentOfSecondIdInTree,
    generateNewIdsForTree,
    substituteEnvironmentVariables,
    setRequestEnvironmentVariable,
    setObjectPathValue,
    getAllHttpRequestsInFolder,
    getParentPath,
    getAuthenticationType,
    hasOwnAuthentication,
} from './helpers'
import {
    getResponsesByCollectionId,
    getCollectionForWorkspace,
    getAllWorkspaces,
    putWorkspace,
    updateWorkspace,
    deleteWorkspace,
    getAllCollectionIdsForGivenWorkspace,
    createCollection,
    createCollections,
    updateCollection,
    saveOAuthTokens,
    createResponse,
    updateResponse,
    deleteResponsesByCollectionIds,
    deleteResponsesByCollectionId,
    deleteResponse,
    deleteResponsesByIds,
    deletePluginsByWorkspace,
    deletePluginsByCollectionIds,
    modifyCollections,
    deleteCollectionsByWorkspaceId,
    getGlobalPlugins,
    getWorkspacePlugins,
    deleteCollectionsByIds,
    createPlugin,
    updatePlugin,
    deletePlugin,
    createPlugins,
    type UpdateCollectionResult,
} from './db'
import { nextTick } from 'vue'
import { clearSkipPersistingActiveTabAfterUpdate } from '@/utils/skip-persisting-active-tab'
import {
    beginItemReload,
    endItemReload,
    enqueueItemWrite,
    scriptWriteKey,
    environmentsKey,
    type ItemFileEntry,
    forgetItems,
    getItemEntry,
    holdUnloadWhile,
    itemWritesSettled,
    loadedSince,
    noteItemCreated,
    noteItemsDeleted,
    createdSince,
    deletedSince,
    peekItemEntry,
    queueWholeItemSave,
    renameItemIds,
    setItemVersion,
} from '@/utils/item-file-versions'
import constants from './constants'
import { emitter } from './event-bus'
import {
    CollectionItem,
    Plugin,
    RequestParam,
    State,
    WorkspaceCache,
    Workspace,
    RequestFinalResponse,
    RequestAuthentication,
    CollectionRunnerResult,
    PluginTestResult,
    BodyIncomplete,
    ResponseProgress,
    ResponseStream,
} from './global'
import * as queryParamsSync from '@/utils/query-params-sync'
import { replaceResponseTagRequestIds } from '@/parsers/tag'
import { type OAuthTokens, setOAuthTokens } from '@/utils/oauth-tokens'
import { computeTargetIndex, isDropIntoOwnSubtree } from '@/utils/sidebar-drop'
import { appendInSortOrder, placeInSortOrder } from '@/utils/sort-order'
import { BODY_INCOMPLETE_MESSAGES, getStreamView, isSendReplaced, markSendReplaced } from '@/utils/response-stream'
import { getResponseContentType } from '@/utils/response'
import { forgetGrpcCallsForItems, forgetGrpcCallsForWorkspace, moveGrpcCallsToNewItemIds } from '@/utils/grpc-calls'
import { noteSocketItemsClosed, takeOpenedSocketKeys } from '@/utils/socket-connections'

// the sends still running on each tab, so a new send can cancel them
const runningSends = new Map<string, Set<AbortController>>()

// script plugins kept in memory whose first save failed, so the editor keeps what was typed and the next edit creates
// them again rather than updating a plugin storage does not hold
const scriptPluginsNotSaved = new Set<string>()

// arrival times live only as long as their response does in memory
function dropResponseChunkTimes(state: State, responses: { _id?: string }[] | undefined) {
    responses?.forEach(response => {
        if(response._id) {
            delete state.responseChunkTimes[response._id]
        }
    })
}

// A socket item's connections are kept apart from its panel, so a tab switch or moving the tab to a window of its own
// keeps them. Once the item is open neither in a tab nor in its own window, nothing can show or disconnect them, so the
// ones its Connect opened are closed: found by its id, never by a prefix of a key, as a file workspace's item id is a
// path another item's can start with, also for a client its tab no longer lists
function closeSocketsOfClosedItems(state: State, items: { _id: string }[]) {
    const openItemIds = new Set([...state.tabs, ...state.detachedTabs].map(tab => tab._id))
    const closedItems = items.filter(item => !openItemIds.has(item._id))
    noteSocketItemsClosed(closedItems.map(item => item._id))
    for(const item of closedItems) {
        for(const socketKey of takeOpenedSocketKeys(item._id)) {
            state.sockets[socketKey]?.close()
            delete state.sockets[socketKey]
        }
    }
}

// one reload of the workspace shown, see refreshWorkspaceCollection
async function reloadWorkspaceCollection(context: ActionContext<State, State>): Promise<boolean> {
    console.log('refreshWorkspaceCollection')

    if(context.state.activeWorkspace === null) {
        throw new Error('activeWorkspace is null')
    }

    const activeWorkspaceId = context.state.activeWorkspace._id
    const previousIds = context.state.collection.map(item => item._id)
    const load = beginItemReload(activeWorkspaceId)
    try {
        return await applyWorkspaceReload(context, activeWorkspaceId, previousIds, load)
    } finally {
        endItemReload()
    }
}

async function applyWorkspaceReload(context: ActionContext<State, State>, activeWorkspaceId: string, previousIds: string[], load: number): Promise<boolean> {
    let read: Awaited<ReturnType<typeof getCollectionForWorkspace>>
    try {
        read = await getCollectionForWorkspace(activeWorkspaceId, null, true)
    } catch(error) {
        // a lost connection to web-standalone rejects where a storage failure answers with an error
        read = { error: error instanceof Error ? error.message : String(error), collection: [], workspace: null, idMap: null }
    }
    const { error, collection, workspace, idMap, versions, environmentVersions } = read

    // a read that failed, such as of a network share gone for a moment, leaves what the page shows and its versions as
    // they are
    if(error) {
        const message = typeof error === 'string' ? error : (error as { message?: string }).message ?? String(error)
        console.error(`The workspace could not be reloaded: ${message}`)
        emitter.emit('error', `The workspace could not be reloaded: ${message}`)
        // a save refused again, once the read works, is told and reloads again, as this reload did not take its place
        itemsWithRefusedSaveShown = new WeakSet()
        return false
    }

    // the ids the page knew, as the map also holds ids from before the last reload
    const previousIdByNewId = new Map<string, string>()
    for(const [previousId, newId] of idMap ?? []) {
        if(previousId !== newId && peekItemEntry(activeWorkspaceId, previousId) !== undefined) {
            previousIdByNewId.set(newId, previousId)
        }
    }
    const previousIdOf = (id: string) => previousIdByNewId.get(id) ?? id
    // a folder's set of environments follows the folder to a new id
    const previousEnvironmentIds = new Map<string, string>()
    for(const [previousId, newId] of idMap ?? []) {
        if(previousId !== newId && peekItemEntry(activeWorkspaceId, environmentsKey(previousId)) !== undefined) {
            previousEnvironmentIds.set(newId, previousId)
        }
    }
    const previousEnvironmentIdOf = (id: string) => previousEnvironmentIds.get(id) ?? id

    // A save the server ran before the read was asked for before the read's reply came, so once the writes asked for
    // by now have ended, every version the files held before the read is in its entry's history
    await Promise.all(collection.map((item: CollectionItem) => itemWritesSettled(activeWorkspaceId, previousIdOf(item._id))))

    // a folder's object is replaced, and the Folder panel with it, and a set of environments with the window showing it,
    // so their saves asked for during that wait go first, or these would go back to what the last reply left
    const chainsOfReplacedObjects = () => [
        ...collection.filter((item: CollectionItem) => item._type === 'request_group').map((item: CollectionItem) => peekItemEntry(activeWorkspaceId, previousIdOf(item._id))?.chain),
        ...Object.keys(environmentVersions ?? {}).map(id => peekItemEntry(activeWorkspaceId, environmentsKey(id && previousEnvironmentIdOf(id)))?.chain),
    ]
    for(let chains = chainsOfReplacedObjects(); ; chains = chainsOfReplacedObjects()) {
        await Promise.all(chains)
        if(chainsOfReplacedObjects().every((chain: Promise<void> | undefined, index: number) => chain === chains[index])) {
            break
        }
    }

    // a newer load was applied meanwhile, such as after the user opened another workspace and came back
    if(loadedSince(load) || context.state.activeWorkspace?._id !== activeWorkspaceId) {
        return false
    }

    // items this page deleted after the read began, which the read still found, also under the id a rename the read
    // came after gave them
    const deletedIds = new Set(collection.map((item: CollectionItem) => item._id).filter((id: string) => deletedSince(activeWorkspaceId, id, load)))
    for(const [previousId, newId] of idMap ?? []) {
        if(deletedSince(activeWorkspaceId, previousId, load)) {
            deletedIds.add(newId)
        }
    }
    for(let index = collection.length - 1; index >= 0; index--) {
        if(deletedIds.has(collection[index]._id)) {
            collection.splice(index, 1)
        }
    }

    // Whether the read of a set of environments is what the page should show. One its entry held since the reload began
    // is older than a save of the page or the same as it, so a save that came after the read stays on screen and is not
    // written back over by what was read. Any other was changed outside Restfox, and replaces what the page held
    const environmentsReadFromOutside: string[] = []
    // a pick saved since this reload began is newer than the read's, which is put right along with its environment
    const keepPickMadeSinceRead = (id: string, read: { currentEnvironment?: unknown, environment?: unknown, environments?: { name: string, environment: object }[] } | null | undefined, held: { currentEnvironment?: unknown } | null | undefined) => {
        if(read && peekItemEntry(activeWorkspaceId, environmentsKey(id && previousEnvironmentIdOf(id)))?.currentEnvironmentPicked) {
            const picked = read.environments?.find(environment => environment.name === held?.currentEnvironment)
            if(picked) {
                read.currentEnvironment = picked.name
                read.environment = picked.environment
            }
        }
    }
    const environmentsReadApply = (id: string, currentEnvironmentRead?: unknown, currentEnvironmentHeld?: unknown) => {
        const version = environmentVersions?.[id]
        if(version === undefined) {
            return true
        }
        const entry = getItemEntry(activeWorkspaceId, environmentsKey(id && previousEnvironmentIdOf(id)))
        if(entry.history.includes(version)) {
            // a pick is kept apart from the set, and a window showing one environment's text must not save it as another's
            if(entry.version === version && currentEnvironmentHeld !== undefined && currentEnvironmentRead !== currentEnvironmentHeld) {
                environmentsReadFromOutside.push(id)
            }
            return entry.version === version
        }
        if(entry.version !== null) {
            environmentsReadFromOutside.push(id)
        }
        setItemVersion(entry, version)
        return true
    }
    const objectsById = itemObjectsById(context.state, activeWorkspaceId)
    for(const item of collection as CollectionItem[]) {
        if(item._type !== 'request_group') {
            continue
        }
        // the collection's object, last in the list, which the Environment window and scripts update, where a tab is a copy.
        // Raw, as a drag and Duplicate clone the raw items
        const previous = toRaw((objectsById.get(previousIdOf(item._id)) ?? objectsById.get(previousEnvironmentIdOf(item._id)))?.at(-1))
        keepPickMadeSinceRead(item._id, item as never, previous)
        if(!environmentsReadApply(item._id, item.currentEnvironment, previous?.currentEnvironment)) {
            if(previous) {
                item.environments = previous.environments
                item.environment = previous.environment
                item.currentEnvironment = previous.currentEnvironment
            }
        }
    }
    keepPickMadeSinceRead('', workspace as never, context.state.activeWorkspace)
    const workspaceEnvironmentsApply = environmentsReadApply('', workspace?.currentEnvironment, context.state.activeWorkspace?.currentEnvironment)
    // An item whose file the reload read at a version its entry held since the reload began keeps its object, so what
    // the user typed while the files were read stays, as do the saves still to send, and keeps its entry's version,
    // which a save since may have moved on. Only an item whose file changed outside Restfox is replaced, and saves
    // asked for before then are not sent
    const kept = collection.map((item: CollectionItem) => {
        const previousId = previousIdOf(item._id)
        const version = versions?.[item._id]
        if(version === undefined) {
            return item
        }
        const entry = getItemEntry(activeWorkspaceId, previousId)
        // a folder holds no typing, so its object is replaced, and only its version follows what was read
        if(item._type === 'request_group') {
            if(!entry.history.includes(version)) {
                setItemVersion(entry, version)
            } else if(entry.version !== version) {
                // a save came after the read, so what it wrote stays on screen for the next save to build on. Raw, as
                // a drag and Duplicate clone the raw items
                const previous = toRaw(objectsById.get(previousId)?.[0])
                if(previous) {
                    item.headers = previous.headers
                    item.authentication = previous.authentication
                }
            }
            return item
        }
        // the object the user edits: the tab open now, else the collection's
        const previous = objectsById.get(previousId)?.[0]
        if(previous && previous._type === item._type && entry.history.includes(version)) {
            return previous
        }
        // saves asked for from the object replaced are not sent
        if(previous) {
            entry.generation++
        }
        setItemVersion(entry, version)
        return item
    })

    kept.forEach((previous: CollectionItem, index: number) => {
        if(previous !== collection[index]) {
            previous._id = collection[index]._id
            previous.parentId = collection[index].parentId
            previous.name = collection[index].name
            // the read order is older than one a merge of this page set since, such as a drag in the sidebar
            if(!peekItemEntry(activeWorkspaceId, previousIdOf(collection[index]._id))?.sortOrderMerged) {
                previous.sortOrder = collection[index].sortOrder
            }
        }
    })
    // in the same turn as the ids change on the kept objects, before a save of one is asked for under its new id
    renameItemIds(activeWorkspaceId, previousIdByNewId)
    const renamedEnvironmentKeys = new Map<string, string>()
    previousEnvironmentIds.forEach((previousId, newId) => renamedEnvironmentKeys.set(environmentsKey(newId), environmentsKey(previousId)))
    renameItemIds(activeWorkspaceId, renamedEnvironmentKeys)
    const readIds = new Set(collection.map((item: CollectionItem) => item._id))
    const renamedIds = new Set(previousIdByNewId.values())
    const goneIds = previousIds.filter(id => !readIds.has(id) && !renamedIds.has(id))
    const goneEnvironmentIds = goneIds.filter(id => ![...previousEnvironmentIds.values()].includes(id) && peekItemEntry(activeWorkspaceId, environmentsKey(id)) !== undefined)
    forgetItems(activeWorkspaceId, [...goneIds, ...goneEnvironmentIds.map(environmentsKey)])
    // items this page created after the read began, which it did not see
    const createdMeanwhile = context.state.collection.filter(item => !readIds.has(item._id) && createdSince(activeWorkspaceId, item._id, load))
    collection.splice(0, collection.length, ...kept, ...createdMeanwhile)
    // and their tabs, which the tabs reload finds through the map
    createdMeanwhile.forEach(item => idMap?.set(item._id, item._id))
    // and of items the read found at the id the page had, which the server's map can lack, as after web-standalone
    // restarted or a new item took the path of one deleted outside Restfox
    previousIds.filter(id => readIds.has(id) && !idMap?.has(id)).forEach(id => idMap?.set(id, id))
    // a running gRPC call follows its item to a new id, as after a rename or a move in a file workspace, and
    // stops when its item is gone, as nothing could stop or show it then
    const collectionIds = new Set(collection.map((item: CollectionItem) => item._id))
    if(idMap) {
        // the map also holds items whose files went away outside Restfox, which the collection no longer has
        moveGrpcCallsToNewItemIds(activeWorkspaceId, previousIds, new Map([...idMap].filter(([, newId]) => collectionIds.has(newId))))
    } else {
        forgetGrpcCallsForItems(activeWorkspaceId, previousIds.filter(id => !collectionIds.has(id)))
    }
    context.commit('setCollection', collection)
    context.state.idMap = idMap

    // is not null if file workspace
    if(workspace) {
        context.state.activeWorkspace.name = workspace.name
        if(workspace.environment) {
            if(workspaceEnvironmentsApply) {
                context.state.activeWorkspace.environment = workspace.environment
                context.state.activeWorkspace.environments = workspace.environments
                context.state.activeWorkspace.currentEnvironment = workspace.currentEnvironment
            }
            context.state.activeWorkspace.dotEnv = workspace.dotEnv
            emitter.emit('dotenv', 'reloaded')
        }
    }

    // once the page holds them, for a window showing one of these sets
    for(const id of environmentsReadFromOutside) {
        const owner = id ? collection.find((item: CollectionItem) => item._id === id) : workspace
        if(owner?.environment) {
            const { environment, environments, currentEnvironment } = owner
            emitter.emit('environmentsChangedOutside', { workspaceId: activeWorkspaceId, collectionId: id ? previousEnvironmentIdOf(id) : null, read: { environment, environments, currentEnvironment } })
        }
    }
    goneEnvironmentIds.forEach(id => emitter.emit('environmentsChangedOutside', { workspaceId: activeWorkspaceId, collectionId: id, read: null }))
    return true
}

// A reload starts once the one before it has applied, as one asked for earlier but done later, after waiting for writes,
// would otherwise lay its older read over the newer one
let collectionReloads: Promise<void> = Promise.resolve()

function inReloadTurn<T>(run: () => Promise<T>): Promise<T> {
    const result = collectionReloads.then(run)
    collectionReloads = result.then(() => undefined, () => undefined)
    return result
}

// a write the storage refused, such as one to a file it cannot read, which it leaves as it is
function reportUpdateError(result: { error: string | null } | undefined) {
    if(result?.error) {
        emitter.emit('error', result.error)
    }
}

// The objects that stand for one item of a workspace, the tab the user edits first: an import can leave a tab on an
// object the collection no longer holds, and another workspace, such as a copy, can have an item of the same id. A
// write of the item goes through the first one's queue, so it keeps its order with the tab's own saves, and all of
// them take the file's new version
// Compared on the raw objects, so a large collection is not read through Vue's proxies once per item looked up, and
// the reactive object is taken only for a match, so a change to it reaches the page
function itemObjectsForId(state: State, workspaceId: string, id: string): CollectionItem[] {
    const objects: CollectionItem[] = []
    const seen = new Set<object>()
    for(const list of itemObjectLists(state)) {
        const rawList = toRaw(list)
        for(let index = 0; index < rawList.length; index++) {
            const raw = toRaw(rawList[index])
            if(raw && raw._id === id && raw.workspaceId === workspaceId && !seen.has(raw)) {
                seen.add(raw)
                objects.push(list[index])
            }
        }
    }
    return objects
}

// The list the sidebar shows an item in, and that list's folder, null for the top. Not the folder the item's parentId
// names: a move into another folder whose write still runs gives every copy of the item the new folder at once, while
// a file workspace's sidebar shows it in the old one until that move ends, so a drag of it, or a drop beside it, goes
// from where it is shown
function shownInSidebar(list: CollectionItem[], id: string, folderId: string | null = null): { list: CollectionItem[], folderId: string | null } | undefined {
    if(list.some(item => item._id === id)) {
        return { list, folderId }
    }
    for(const item of list) {
        const found = item.children ? shownInSidebar(item.children, id, item._id) : undefined
        if(found) {
            return found
        }
    }
    return undefined
}

// A new item took the id of one the page still shows, whose file was deleted outside Restfox: the old objects go, tabs
// included, and saves still asked for from them are not sent, as they would otherwise pass as saves of the new file
function dropObjectsReplacedByCreate(context: ActionContext<State, State>, workspaceId: string, id: string) {
    const objects = itemObjectsForId(context.state, workspaceId, id)
    if(objects.length === 0) {
        return
    }
    getItemEntry(workspaceId, id).generation++
    const detachedTab = context.state.detachedTabs.find(tab => tab._id === id)
    if(detachedTab) {
        context.commit('closeDetachedTab', detachedTab)
    }
    context.commit('closeTab', id)
    context.state.collection = context.state.collection.filter(item => item._id !== id)
    removeFromTree(context.state.collectionTree, '_id', id)
}

// the same for every item of a workspace at once, as a reload looks up each item it read
function itemObjectsById(state: State, workspaceId: string): Map<string, CollectionItem[]> {
    const objectsById = new Map<string, CollectionItem[]>()
    const seen = new Set<object>()
    for(const list of itemObjectLists(state)) {
        const rawList = toRaw(list)
        for(let index = 0; index < rawList.length; index++) {
            const raw = toRaw(rawList[index])
            if(raw && raw.workspaceId === workspaceId && !seen.has(raw)) {
                seen.add(raw)
                const objects = objectsById.get(raw._id) ?? []
                objects.push(list[index])
                objectsById.set(raw._id, objects)
            }
        }
    }
    return objectsById
}

function itemObjectLists(state: State): CollectionItem[][] {
    return [state.activeTab ? [state.activeTab] : [], state.tabs, state.detachedTabs, state.collection]
}

// A merge of one field into an item's file, such as its sort order, which keeps a change made outside Restfox. When the
// page held the version the file had before, the objects for the item take the merged fields, as the field may have
// been set on a copy, such as the sidebar's during a drag, and the entry the new version. When it held another, the file
// had such a change, which the merge would otherwise hide from the watcher, so the workspace shown reloads. A browser
// workspace or a server that sends no version has nothing to compare
async function mergeIntoItemFile(context: ActionContext<State, State>, item: CollectionItem, updatedFields: Partial<CollectionItem>): Promise<UpdateCollectionResult> {
    const workspaceId = item.workspaceId
    // a folder's headers and auth, which replace the file's, go from the version the page holds
    const checksFolderSettings = item._type === 'request_group' && ('headers' in updatedFields || 'authentication' in updatedFields)
    const result = await enqueueItemWrite(getItemEntry(workspaceId, item._id), async(entry, sent) => {
        let result: UpdateCollectionResult
        try {
            result = await updateCollection(workspaceId, item._id, updatedFields, checksFolderSettings ? entry.version ?? undefined : undefined, sent)
        } catch(error) {
            // such as a write to a read-only file, which the callers show as they show a refusal
            return { result: { error: error instanceof Error ? error.message : String(error) }, changedOutside: false }
        }
        // the file is gone, or a folder's headers or auth changed outside Restfox
        if(result.changedOutside) {
            return { result, changedOutside: true }
        }
        if(result.error || entry.version === null || result.version === undefined) {
            return { result, changedOutside: false }
        }
        if(entry.version === result.versionBefore) {
            setItemVersion(entry, result.version)
            if('sortOrder' in updatedFields) {
                entry.sortOrderMerged = true
            }
            return { result, changedOutside: false }
        }
        return { result, changedOutside: entry.version !== result.version }
    })
    if(!result.result.error && !result.changedOutside) {
        // the id the item has now, as a reload may have moved it meanwhile
        for(const object of itemObjectsForId(context.state, workspaceId, item._id)) {
            Object.assign(object, updatedFields)
        }
    }
    // told once and reloaded once, as the Folder panel asks for a save on every keystroke
    if(checksFolderSettings && result.changedOutside) {
        reportItemChangedOutside(context, item)
        return { error: null, changedOutside: true }
    }
    if(result.changedOutside && context.state.activeWorkspace?._id === workspaceId) {
        context.dispatch('refreshWorkspace')
    }
    return result.result
}

// a toast for an item whose saves keep failing is shown once, until one of them goes through
const itemsWithFailedSaveShown = new WeakSet<object>()
let itemsWithRefusedSaveShown = new WeakSet<object>()

function reportItemSaveFailure(item: CollectionItem, error: string) {
    const message = `${item.name} could not be saved: ${error}`
    console.error(message)
    if(!itemsWithFailedSaveShown.has(toRaw(item))) {
        itemsWithFailedSaveShown.add(toRaw(item))
        emitter.emit('error', message)
    }
}

// the reload replaces the object, as its file changed, so later edits go to the item as it is on disk
function reportItemChangedOutside(context: ActionContext<State, State>, item: CollectionItem) {
    const shown = context.state.activeWorkspace?._id === item.workspaceId
    const message = shown
        ? `${item.name} changed outside Restfox and was reloaded. Your last edit to it was not saved.`
        : `${item.name} changed outside Restfox, so your last edit to it was not saved.`
    console.warn(message)
    if(itemsWithRefusedSaveShown.has(toRaw(item))) {
        return
    }
    itemsWithRefusedSaveShown.add(toRaw(item))
    emitter.emit('error', message)
    if(shown) {
        context.dispatch('refreshWorkspace')
    }
}

// A set of environments changed outside Restfox: what the page held is replaced by the reload, and a script's value
// waiting on this save is set again on what the reload brought
function environmentsChangedOutside(entry: ItemFileEntry, workspaceId: string, retries: (() => void)[]) {
    entry.retriesAfterReload.push(...retries)
    if(entry.reloadAsked) {
        return
    }
    const shown = store.state.activeWorkspace?._id === workspaceId
    const message = shown
        ? 'Environments changed outside Restfox and were reloaded. Your last change to them was not saved.'
        : 'Environments changed outside Restfox, so your last change to them was not saved.'
    console.warn(message)
    emitter.emit('error', message)
    if(!shown) {
        entry.retriesAfterReload.length = 0
        return
    }
    entry.reloadAsked = true
    const reloadEnded = (applied: unknown) => {
        entry.reloadAsked = false
        const waiting = entry.retriesAfterReload.splice(0)
        // a value set on what the reload brought, and only there. A reload that was given up sets none, nor does one that
        // read another workspace opened meanwhile, as a script's value is written to the workspace shown
        if(applied === true && store.state.activeWorkspace?._id === workspaceId) {
            waiting.forEach(retry => retry())
        }
    }
    store.dispatch('refreshWorkspace').then(reloadEnded, () => reloadEnded(false))
}

// Saves one set of environments, a folder's or the workspace's, one at a time and from the version the page holds, as
// a save writes every file of the set and deletes those missing from its list. The list is read when the save runs, so
// a save waiting for another takes in every change since. retryAfterReload is for a value a script set, with no user
// to tell
function saveEnvironmentsOfSet(workspaceId: string, collectionId: string | null, environments: unknown[], retryAfterReload?: () => void) {
    const entry = getItemEntry(workspaceId, environmentsKey(collectionId))
    if(retryAfterReload) {
        entry.retriesAfterRefusal.push(retryAfterReload)
    }
    queueWholeItemSave(entry, { environments }, async(save, generation, sent) => {
        const retries = entry.retriesAfterRefusal.splice(0)
        // a load of the workspace read another version since this save was asked for
        if(entry.generation > generation) {
            environmentsChangedOutside(entry, workspaceId, retries)
            return
        }
        const environmentsToSave = JSON.parse(JSON.stringify(save.environments))
        const version = entry.version ?? undefined
        let result: { error: string | null, changedOutside?: boolean, version?: string }
        try {
            result = collectionId
                ? await updateCollection(workspaceId, collectionId, { environments: environmentsToSave }, version, sent)
                : await updateWorkspace(workspaceId, { environments: environmentsToSave }, false, version, sent)
        } catch(error) {
            // a failed write, which nothing awaiting a mutation would see, shown as a refused one is
            console.error(collectionId ? 'Error saving folder environments' : 'Error saving workspace environments', error)
            emitter.emit('error', error instanceof Error ? error.message : String(error))
            return
        }
        if(result.changedOutside) {
            entry.refusals++
            environmentsChangedOutside(entry, workspaceId, retries)
            return
        }
        reportUpdateError(result)
        if(result.version !== undefined) {
            setItemVersion(entry, result.version)
        }
    }, () => undefined)
}

// A pick of the current environment, in turn with its set's saves, and not made when a save of the set asked for before
// it was refused, as it can name an environment that save would have added or renamed
function saveCurrentEnvironmentPick(workspaceId: string, collectionId: string | null, write: () => Promise<void>) {
    const entry = getItemEntry(workspaceId, environmentsKey(collectionId))
    const refusals = entry.refusals
    enqueueItemWrite(entry, async(_entry, sent) => {
        sent()
        if(entry.refusals === refusals) {
            await write()
            entry.currentEnvironmentPicked = true
        }
    })
}

// A script's code changed outside Restfox: the workspace's scripts are read again, and the editor shows the file's code
function scriptChangedOutside(workspaceId: string) {
    const shown = store.state.activeWorkspace?._id === workspaceId
    const message = shown
        ? 'This script changed outside Restfox and was reloaded. Your last change to it was not saved.'
        : 'This script changed outside Restfox, so your last change to it was not saved.'
    console.warn(message)
    emitter.emit('error', message)
    if(shown) {
        store.commit('loadWorkspacePlugins')
    }
}

// A script's save failed: its code goes back, on the object shown now too, as a read may have replaced the one the save
// began on, unless a later save has set its own
function putBackScriptCode(plugin: Plugin, codeAsked: unknown, previousCode: Plugin['code']) {
    const shown = store.state.plugins.workspace.find(item => item._id === plugin._id)
    for(const object of shown ? [plugin, shown] : [plugin]) {
        if(toRaw(object.code) === toRaw(codeAsked)) {
            object.code = previousCode
        }
    }
}

// when each script's save was last asked for, so a read of the scripts begun before it does not put older code on screen
let scriptSavesAsked = 0
let scriptReadsAsked = 0
const scriptSaveAskedAt = new Map<string, number>()

function noteScriptSaveAsked(pluginId: string) {
    scriptSaveAskedAt.set(pluginId, ++scriptSavesAsked)
}

// environments a file workspace refused while copying or importing folders, which were made without them, also before
// an error that stopped the rest
function reportEnvironmentsErrors(result: { results: { environmentsError?: string | null }[] }) {
    for(const collectionItemResult of result.results) {
        reportUpdateError({ error: collectionItemResult.environmentsError ?? null })
    }
}

async function loadResponses(state: State, tabId: string) {
    if(tabId in state.responses) {
        return
    }

    if(state.activeWorkspace === null) {
        throw new Error('activeWorkspace is null')
    }

    const workspaceId = state.activeWorkspace._id
    const responses = await getResponsesByCollectionId(workspaceId, tabId)
    if(state.activeWorkspace?._id !== workspaceId) {
        return
    }
    state.responses[tabId] = responses
    // a response shown while the history loaded, such as a gRPC call that ended and is being saved, stays shown
    if((tabId in state.requestResponses) && state.requestResponses[tabId] !== null) {
        return
    }
    if(state.responses[tabId].length > 0) {
        state.requestResponses[tabId] = state.responses[tabId][0]
        state.requestResponseStatus[tabId] = 'loaded'
    } else {
        state.requestResponses[tabId] = null
        state.requestResponseStatus[tabId] = 'pending'
    }
}

function setActiveTab(state: State, tab: CollectionItem, scrollSidebarItemIntoView = false, persistActiveWorkspaceTabsBool = true) {
    // skip setActiveTab as it's already the active tab
    if(state.activeTab && state.activeTab._id === tab._id) {
        return
    }

    console.log('setActiveTab', tab._id)

    // migrating old unsynced query params to new format, for the types that had them: a gRPC item's url is a server
    // address with no query, and a type only a newer version knows is never changed
    if((tab._type === 'request' || tab._type === 'socket') && ('url' in tab || 'parameters' in tab)) {
        queryParamsSync.migrateOldData(tab)
    }

    state.activeTab = tab

    loadResponses(state, tab._id)
    if(scrollSidebarItemIntoView) {
        if(tab.parentId) {
            let currentParentId: string | null | undefined = tab.parentId
            while (currentParentId) {
                const parentFolder = findItemInTreeById(state.collectionTree, currentParentId)
                if(parentFolder && parentFolder.collapsed) {
                    parentFolder.collapsed = false
                    store.dispatch('saveCollectionItemCollapsedState', { _id: parentFolder._id, collapsed: parentFolder.collapsed })
                    console.log(`parent folder ${parentFolder.name} was collapsed and has been auto expanded`)
                }
                currentParentId = parentFolder?.parentId
            }
        }
        nextTick(() => {
            const activeSidebarElement = document.querySelector(`.sidebar-list-container div[data-id="${tab._id}"]`)
            if(activeSidebarElement) {
                activeSidebarElement.scrollIntoView({
                    behavior: 'auto',
                    block: 'center',
                    inline: 'center'
                })
            }

            // also scroll active tab element into view
            const activeTabElement = document.querySelector(`.tabs-container > div[data-id="${tab._id}"]`)
            activeTabElement?.scrollIntoView()
        })
    }

    if(persistActiveWorkspaceTabsBool) {
        persistActiveWorkspaceTabs(state)
    }
}

function getAllParents(collection: CollectionItem[], parentArray: CollectionItem[], request: CollectionItem) {
    if(!request.parentId) {
        return
    }
    const requestParent = collection.find(item => item._id === request.parentId)
    if(requestParent) {
        parentArray.push(requestParent)
        getAllParents(collection, parentArray, requestParent)
    }
}

async function getEnvironmentForRequest(requestWorkspace: Workspace, requestParentArray: CollectionItem[], mode: ResolutionMode, options: ResolutionOptions) {
    let environment = requestWorkspace.environment ? JSON.parse(JSON.stringify(requestWorkspace.environment)) : {}

    if(requestWorkspace._type === 'file') {
        const dotEnv = requestWorkspace._type === 'file' ? requestWorkspace.dotEnv as Record<string, string> : {}
        Object.keys(dotEnv).forEach(key => {
            // this varName array join trick is needed as vite build changes all strings that match process.env to {}
            const varName = [
                'process',
                'env',
                key
            ].join('.')
            environment[varName] = dotEnv[key]
        })
        // substitute process.env variables in workspace environment
        environment = JSON.parse(await substituteEnvironmentVariables(environment, JSON.stringify(environment), mode, { ...options, resolvePromptTags: false, workspaceId: requestWorkspace._id }))
    }

    const headers: Record<string, string[]> = {}
    let authentication: RequestAuthentication | undefined = undefined

    for(const parent of requestParentArray) {
        if(parent.environment) {
            let tempEnvironment = JSON.stringify(parent.environment)
            // a prompt tag is left for the send, this runs for every open tab on each tab switch
            tempEnvironment = await substituteEnvironmentVariables(environment, tempEnvironment, mode, { ...options, resolvePromptTags: false, workspaceId: requestWorkspace._id })
            tempEnvironment = JSON.parse(tempEnvironment)
            Object.assign(environment, tempEnvironment)
        }

        if(parent.authentication && hasOwnAuthentication(parent.authentication)) {
            authentication = parent.authentication
        } else if(getAuthenticationType(parent.authentication) === 'none') {
            // a folder set to No Auth stops the auth of the folders above it, one whose own auth is unticked passes it through
            authentication = undefined
        }

        if(parent.headers) {
            const parentHeadersObject: Record<string, string[]> = {}
            parent.headers.filter(header => !header.disabled && header.name !== '').forEach(header => {
                if(parentHeadersObject[header.name]) {
                    parentHeadersObject[header.name].push(header.value)
                } else {
                    parentHeadersObject[header.name] = [header.value]
                }
            })
            Object.assign(headers, parentHeadersObject)
        }
    }

    return { environment, parentHeaders: headers, parentAuthentication: authentication }
}

const workspaceCache: WorkspaceCache = {
    tabs: {},
    activeTab: {}
}

async function loadWorkspaceTabs(context: ActionContext<State, State>) {
    const state = context.state

    if(state.activeWorkspace === null) {
        throw new Error('activeWorkspace is null')
    }

    const workspaceId = state.activeWorkspace._id

    const reloadDetachedTabs = (detachedTabIds = state.detachedTabs.map(detachedTab => detachedTab._id)) => {
        const detachedTabs = state.collection.filter(collectionItem => detachedTabIds.includes(collectionItem._id))
        detachedTabs.sort((a, b) => detachedTabIds.indexOf(a._id) - detachedTabIds.indexOf(b._id))
        state.detachedTabs = detachedTabs
    }

    const originalTabIds = state.activeWorkspace.tabIds ?? []
    const detachedTabIds = state.detachedTabs.map(detachedTab => detachedTab._id)
    const tabIds: string[] = []
    const newDetachedTabIds: string[] = []

    const idMap = state.idMap
    let activeTabId: string | null = null

    if(idMap !== null) {
        originalTabIds.forEach(tabId => {
            const retrievedTabId = idMap.get(tabId)
            if(retrievedTabId) {
                tabIds.push(retrievedTabId)
            }
        })
        detachedTabIds.forEach(tabId => {
            const retrievedTabId = idMap.get(tabId)
            if(retrievedTabId) {
                newDetachedTabIds.push(retrievedTabId)
            }
        })
        if(state.activeWorkspace.activeTabId) {
            activeTabId = idMap.get(state.activeWorkspace.activeTabId) ?? null
        }
    } else {
        tabIds.push(...originalTabIds)
        newDetachedTabIds.push(...detachedTabIds)
        activeTabId = state.activeWorkspace.activeTabId ?? null
    }

    const tabIdsOrder: { [tabId: string]: number } = {}

    // to restore tab ordering
    tabIds.forEach((tabId, index) => {
        tabIdsOrder[tabId] = index
    })

    // TODO completely remove usages of workspaceCache, as it doesn't seem useful anymore
    // seems like I'm now just using it as a variable to store some data
    delete workspaceCache.tabs[workspaceId]

    workspaceCache.tabs[workspaceId] = state.collection.filter(collectionItem => tabIds.includes(collectionItem._id)).sort((a, b) => tabIdsOrder[a._id] - tabIdsOrder[b._id])

    let activeTab = workspaceCache.tabs[workspaceId].find(tab => tab._id === activeTabId)
    if(activeTab === undefined) {
        if(workspaceCache.tabs[workspaceId].length > 0) {
            activeTab = workspaceCache.tabs[workspaceId][0]
        }
    }
    workspaceCache.activeTab[workspaceId] =  activeTab ?? null

    state.tabs = workspaceCache.tabs[workspaceId]
    state.activeTab = null

    if(workspaceCache.activeTab[workspaceId]) {
        setActiveTab(state, workspaceCache.activeTab[workspaceId] as CollectionItem, true, false)
    }

    reloadDetachedTabs(newDetachedTabIds)

    context.dispatch('reloadTabEnvironmentResolved')
}

// Called when
// - Tab added
// - Tab made active / switched to
// - Tab closed
// - Tab reordered
async function persistActiveWorkspaceTabs(state: State) {
    if(state.activeWorkspace === null) {
        throw new Error('activeWorkspace is null')
    }

    workspaceCache.tabs[state.activeWorkspace._id] = state.tabs
    workspaceCache.activeTab[state.activeWorkspace._id] = state.activeTab

    const tabIds = state.tabs.map(tab => tab._id)
    const activeTabId = state.activeTab ? state.activeTab._id : null

    // persist to already loaded workspace state
    state.activeWorkspace.tabIds = tabIds
    state.activeWorkspace.activeTabId = activeTabId

    // persist to db
    await updateWorkspace(state.activeWorkspace._id, {
        tabIds,
        activeTabId
    })

    console.log('persistActiveWorkspaceTabs', {
        tabIds,
        activeTabId
    })
}

export const store = createStore<State>({
    devtools: true,
    state() {
        return {
            collection: [],
            collectionTree: [],
            tabs: [],
            detachedTabs: [],
            activeTab: null,
            requestResponseStatus: {},
            requestResponseStreams: {},
            responseChunkTimes: {},
            extractPathInputs: {},
            requestResponses: {},
            requestAbortController: {},
            responses: {},
            showImportModal: false,
            showImportAsCurlModal: false,
            showImportModalSelectedRequestGroupId: null,
            showBackupAndRestoreModal: false,
            collectionFilter: '',
            activeSidebarItemForContextMenu: '',
            sidebarContextMenuElement: null,
            workspaces: [],
            activeWorkspace: null,
            activeWorkspaceLoaded: false,
            plugins: {
                global: [],
                workspace: [],
            },
            requestResponseLayout: 'left-right',
            theme: 'light',
            githubStarCount: '0',
            sidebarItemTemporaryName: {},
            flags: {
                hideBrowserRelatedResponsePanelErrors: false,
                browserExtensionEnabled: false,
                isBrowser: true,
                isWebStandalone: false,
                isElectron: false,
                disableSSLVerification: false,
                caCertificates: null,
                proxy: null,
                electronSwitchToChromiumFetch: false,
                requestTimeout: 0,
                disableIframeSandbox: false,
                disableAutoUpdate: false,
                showTabs: true,
                hidePasswordFields: false,
                responseLineWrapping: true,
            },
            settings: {
                customResponseFormats: [],
            },
            openContextMenuElement: null,
            sockets: {},
            tabEnvironmentResolved: {},
            tabEnvironmentResolvedRefresh: 0,
            idMap: null,
            skipPersistingActiveTab: false,
            consoleLogs: [],
            collectionRunner: {
                isRunning: false,
                sourceId: null,
                sourceName: null,
                allRequests: [],
                selectedRequests: [],
                currentRequestIndex: 0,
                currentIteration: 1,
                totalIterations: 1,
                delayMs: 0,
                results: [],
                abortController: null,
                continueOnError: true,
                startTime: null,
                currentRequestId: null
            },
            activeMobilePanel: 'content' as 'collections' | 'content' | 'response',
            showEnvironmentModal: false,
            showSettingsModal: false,
            showPluginManagerModal: false,
            showLogsModal: false,
        }
    },
    getters: {
        collectionTreeFiltered(state) {
            if(state.collectionFilter) {
                return filterTree(state.collectionTree, state.collectionFilter)
            }

            return state.collectionTree
        },
        enabledPlugins(state) {
            return [...state.plugins.global, ...state.plugins.workspace].filter(plugin => plugin.enabled)
        }
    },
    mutations: {
        setActiveMobilePanel(state, panel: 'collections' | 'content' | 'response') {
            state.activeMobilePanel = panel
        },
        showEnvironmentModal(state, value: boolean) {
            state.showEnvironmentModal = value
        },
        showSettingsModal(state, value: boolean) {
            state.showSettingsModal = value
        },
        showPluginManagerModal(state, value: boolean) {
            state.showPluginManagerModal = value
        },
        showLogsModal(state, value: boolean) {
            state.showLogsModal = value
        },
        closeTab(state, collectionItemId) {
            const tabIndex = state.tabs.findIndex(tabItem => tabItem._id === collectionItemId)

            if(tabIndex === -1) {
                return
            }

            const tabIndexLeft = tabIndex - 1
            const tabIndexRight = tabIndex + 1

            if(state.activeTab && state.activeTab._id === collectionItemId) {
                state.activeTab = tabIndexLeft >= 0 ? state.tabs[tabIndexLeft] : (tabIndexRight <= state.tabs.length - 1 ? state.tabs[tabIndexRight] : null)
            }

            const [closedTab] = state.tabs.splice(tabIndex, 1)
            closeSocketsOfClosedItems(state, [closedTab])
        },
        closeAllTabs(state) {
            const closedTabs = state.tabs
            state.activeTab = null
            state.tabs = []
            persistActiveWorkspaceTabs(state)
            closeSocketsOfClosedItems(state, closedTabs)
        },
        // the tab a window of its own showed, which a workspace switch may already have dropped from the list
        closeDetachedTab(state, detachedTab: CollectionItem) {
            state.detachedTabs = state.detachedTabs.filter(tab => tab._id !== detachedTab._id)
            closeSocketsOfClosedItems(state, [detachedTab])
        },
        // the tabs a workspace kept while another was open, or none was, as on the Workspaces page
        closeWorkspaceSockets(state, workspaceId: string) {
            closeSocketsOfClosedItems(state, workspaceCache.tabs[workspaceId] ?? [])
        },
        showImportModal(state, value) {
            state.showImportModal = value
        },
        showImportAsCurlModal(state, value) {
            state.showImportAsCurlModal = value
        },
        showImportModalSelectedRequestGroupId(state, value) {
            state.showImportModalSelectedRequestGroupId = value
        },
        showBackupAndRestoreModal(state, value) {
            state.showBackupAndRestoreModal = value
        },
        setCollection(state, collection) {
            state.collection = collection
            const collectionTree = toTree(state.collection)
            sortTree(collectionTree)
            state.collectionTree = collectionTree
        },
        setCollectionFilter(state, filter) {
            state.collectionFilter = filter
        },
        setActiveSidebarItemForContextMenu(state, payload) {
            state.activeSidebarItemForContextMenu = payload.sidebarItem
            state.sidebarContextMenuElement = payload.element
        },
        clearActiveSidebarItemForContextMenu(state) {
            state.activeSidebarItemForContextMenu = null
            state.sidebarContextMenuElement = null
        },
        async updateCollectionItemEnvironment(state, { collectionId, environment, workspaceId = state.activeWorkspace?._id }) {
            if(environment) {
                if(!workspaceId) {
                    throw new Error('activeWorkspace is null')
                }

                await updateCollection(workspaceId, collectionId, { environment: JSON.parse(JSON.stringify(environment)) })
            }
        },
        async updateWorkspaceEnvironment(_state, { workspaceId, environment }) {
            if(environment) {
                await updateWorkspace(workspaceId, { environment: JSON.parse(JSON.stringify(environment)) })
            }
        },
        updateCollectionItemEnvironments(state, { collectionId, environments, workspaceId = state.activeWorkspace?._id, retryAfterReload }) {
            if(environments) {
                if(!workspaceId) {
                    throw new Error('activeWorkspace is null')
                }

                saveEnvironmentsOfSet(workspaceId, collectionId, environments, retryAfterReload)
            }
        },
        updateWorkspaceEnvironments(_state, { workspaceId, environments, retryAfterReload }) {
            if(environments) {
                saveEnvironmentsOfSet(workspaceId, null, environments, retryAfterReload)
            }
        },
        updateCollectionItemCurrentEnvironment(state, { collectionId, currentEnvironment }) {
            if(currentEnvironment) {
                if(state.activeWorkspace === null) {
                    throw new Error('activeWorkspace is null')
                }

                const workspaceId = state.activeWorkspace._id
                saveCurrentEnvironmentPick(workspaceId, collectionId, async() => {
                    try {
                        reportUpdateError(await updateCollection(workspaceId, collectionId, { currentEnvironment: currentEnvironment }))
                    } catch(error) {
                        // a failed write, which nothing awaiting a mutation would see, shown as a refused one is
                        console.error('Error saving folder environment pick', error)
                        emitter.emit('error', error instanceof Error ? error.message : String(error))
                    }
                })
            }
        },
        updateWorkspaceCurrentEnvironment(_state, { workspaceId, currentEnvironment }) {
            if(currentEnvironment) {
                saveCurrentEnvironmentPick(workspaceId, null, async() => {
                    reportUpdateError(await updateWorkspace(workspaceId, { currentEnvironment: currentEnvironment }))
                })
            }
        },
        setWorkspaces(state, workspaces) {
            state.workspaces = workspaces
        },
        async setActiveWorkspace(state, workspace) {
            state.activeWorkspace = workspace
            if(workspace === null) {
                state.tabs = []
                state.activeTab = null
                state.plugins.workspace = []
                state.idMap = null
            }
        },
        async loadWorkspacePlugins(state) {
            if(state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }
            console.log('loadWorkspacePlugins')
            const load = ++scriptReadsAsked
            const workspaceId = state.activeWorkspace._id
            const savesAskedBefore = scriptSavesAsked
            // a save already asked for reaches the storage first, or the read brings older code than the page holds
            await Promise.all(state.plugins.workspace.map(plugin => itemWritesSettled(workspaceId, scriptWriteKey(plugin._id))))
            const plugins = await getWorkspacePlugins(workspaceId)
            // a newer read has been asked for, or the workspace was left
            if(load !== scriptReadsAsked || state.activeWorkspace?._id !== workspaceId) {
                return
            }
            const askedSince = (pluginId: string) => (scriptSaveAskedAt.get(pluginId) ?? 0) > savesAskedBefore
            const pluginsShown = new Map(state.plugins.workspace.map(plugin => [plugin._id, plugin]))
            for(const plugin of plugins) {
                const shown = pluginsShown.get(plugin._id)
                if(shown && askedSince(plugin._id)) {
                    plugin.code = toRaw(shown.code)
                }
                pluginsShown.delete(plugin._id)
            }
            // and one made since, which the read did not find
            state.plugins.workspace = [...plugins, ...[...pluginsShown.values()].filter(plugin => askedSince(plugin._id))]
            emitter.emit('plugins', {
                name: 'loaded'
            })
        },
        async addPlugin(state, plugin) {
            const newPlugin = {
                _id: nanoid(),
                type: plugin.type,
                name: plugin.name,
                code: plugin.code,
                workspaceId: plugin.workspaceId,
                collectionId: plugin.collectionId,
                enabled: true,
                createdAt: new Date().getTime(),
                updatedAt: new Date().getTime()
            }

            try {
                if(newPlugin.workspaceId === null && newPlugin.collectionId === null) {
                    await createPlugin(newPlugin)
                    state.plugins.global.push(newPlugin)
                } else {
                    if(state.activeWorkspace === null) {
                        throw new Error('activeWorkspace is null')
                    }

                    await createPlugin(newPlugin, state.activeWorkspace._id)
                    state.plugins.workspace.push(newPlugin)
                }
            } catch(error: any) {
                emitter.emit('error', error.message)
            }
        },
        async updatePlugin(state, plugin) {
            const updatePluginData = {
                name: plugin.name,
                code: plugin.code,
                workspaceId: plugin.workspaceId,
                updatedAt: new Date().getTime()
            }

            try {
                const foundPlugin = [...state.plugins.global, ...state.plugins.workspace].find(item => item._id === plugin._id)
                const previousWorkspaceId = foundPlugin.workspaceId
                const newWorkspaceId = plugin.workspaceId
                // the code too, unless it was set when the save was asked for, where a later save may have set its own
                let fieldsSaved: Partial<typeof updatePluginData> = updatePluginData

                // plugin scope changed from global to workspace
                if(!previousWorkspaceId && newWorkspaceId && state.activeWorkspace?._type === 'file') {
                    await createPlugin({ ...toRaw(foundPlugin), ...updatePluginData }, newWorkspaceId)
                    await deletePlugin(plugin._id)
                // plugin scope changed from workspace to global
                } else if(previousWorkspaceId && !newWorkspaceId && state.activeWorkspace?._type === 'file') {
                    await createPlugin({ ...toRaw(foundPlugin), ...updatePluginData })
                    await deletePlugin(plugin._id, previousWorkspaceId, foundPlugin.collectionId ?? null)
                } else if(newWorkspaceId === null && !foundPlugin.collectionId) {
                    await updatePlugin(plugin._id, updatePluginData)
                } else {
                    if(state.activeWorkspace === null) {
                        throw new Error('activeWorkspace is null')
                    }

                    const workspaceId = state.activeWorkspace._id
                    const expectedCode = JSON.parse(JSON.stringify(foundPlugin.code))
                    const previousCode = foundPlugin.code
                    const putBackCode = () => putBackScriptCode(foundPlugin, updatePluginData.code, previousCode)
                    // at once, as the next save of this script goes from what this one leaves, and a read of the scripts
                    // already running keeps it
                    foundPlugin.code = updatePluginData.code
                    noteScriptSaveAsked(plugin._id)
                    let result
                    try {
                        result = await enqueueItemWrite(getItemEntry(workspaceId, scriptWriteKey(plugin._id)), () => updatePlugin(plugin._id, updatePluginData, workspaceId, foundPlugin.collectionId ?? null, expectedCode))
                    } catch(error) {
                        putBackCode()
                        throw error
                    }
                    if(result?.changedOutside) {
                        putBackCode()
                        scriptChangedOutside(workspaceId)
                        return
                    }
                    fieldsSaved = { name: updatePluginData.name, workspaceId: updatePluginData.workspaceId, updatedAt: updatePluginData.updatedAt }
                }

                Object.assign(foundPlugin, fieldsSaved)

                if(!previousWorkspaceId && newWorkspaceId) {
                    state.plugins.global = state.plugins.global.filter(item => item._id !== foundPlugin._id)
                    state.plugins.workspace.push(foundPlugin)
                }
                if(previousWorkspaceId && !newWorkspaceId) {
                    state.plugins.workspace = state.plugins.workspace.filter(item => item._id !== foundPlugin._id)
                    state.plugins.global.push(foundPlugin)
                }
            } catch(error: any) {
                emitter.emit('error', error.message)
            }
        },
        async updatePluginStatus(state, plugin) {
            try {
                const foundPlugin = [...state.plugins.global, ...state.plugins.workspace].find(item => item._id === plugin._id)

                if(foundPlugin.workspaceId === null && !foundPlugin.collectionId) {
                    await updatePlugin(plugin._id, { enabled: plugin.enabled })
                } else {
                    if(state.activeWorkspace === null) {
                        throw new Error('activeWorkspace is null')
                    }

                    await updatePlugin(plugin._id, { enabled: plugin.enabled }, state.activeWorkspace._id, foundPlugin.collectionId ?? null)
                }

                foundPlugin.enabled = plugin.enabled
            } catch(error: any) {
                emitter.emit('error', error.message)
            }
        },
        async deletePlugin(state, pluginId) {
            try {
                const foundPlugin = [...state.plugins.global, ...state.plugins.workspace].find(item => item._id === pluginId)

                if(foundPlugin.workspaceId === null && !foundPlugin.collectionId) {
                    await deletePlugin(pluginId)
                    state.plugins.global = state.plugins.global.filter(plugin => plugin._id !== pluginId)
                } else {
                    if(state.activeWorkspace === null) {
                        throw new Error('activeWorkspace is null')
                    }

                    await deletePlugin(pluginId, state.activeWorkspace._id, foundPlugin.collectionId ?? null)
                    state.plugins.workspace = state.plugins.workspace.filter(plugin => plugin._id !== pluginId)
                }
            } catch(error: any) {
                emitter.emit('error', error.message)
            }
        },
        // These act on the active tab's item, or on the one given, such as a panel's in a window of its own, whose item
        // is not the main window's active tab
        async clearResponseHistory(state, collectionItem?: CollectionItem) {
            const item = collectionItem ?? state.activeTab
            await deleteResponsesByCollectionId(item.workspaceId, item._id)
            dropResponseChunkTimes(state, state.responses[item._id])
            state.responses[item._id] = []
            state.requestResponses[item._id] = null
            state.requestResponseStatus[item._id] = 'pending'
        },
        async renameCurrentlyActiveResponse(state, payload: string | { name: string, collectionItem: CollectionItem }) {
            const { name: newResponseName, collectionItem: item } = typeof payload === 'string' ? { name: payload, collectionItem: state.activeTab } : payload
            const activeResponse = state.requestResponses[item._id]
            activeResponse.name = newResponseName !== '' ? newResponseName : null
            // the history entry, which is a copy of the one shown once a send saved it
            const historyEntry = state.responses[item._id]?.find(response => response._id === activeResponse._id)
            if(historyEntry) {
                historyEntry.name = activeResponse.name
            }
            await updateResponse(item.workspaceId, activeResponse.collectionId, activeResponse._id, { name: activeResponse.name })
        },
        async deleteCurrentlyActiveResponse(state, collectionItem?: CollectionItem) {
            const item = collectionItem ?? state.activeTab
            const responseToDelete = state.requestResponses[item._id]
            await deleteResponse(item.workspaceId, responseToDelete.collectionId, responseToDelete._id)
            dropResponseChunkTimes(state, [responseToDelete])
            state.responses[item._id] = state.responses[item._id].filter(response => response._id !== responseToDelete._id)
            if(state.responses[item._id].length > 0) {
                state.requestResponses[item._id] = state.responses[item._id][0]
                state.requestResponseStatus[item._id] = 'loaded'
            } else {
                state.requestResponses[item._id] = null
                state.requestResponseStatus[item._id] = 'pending'
            }
        },
        persistActiveWorkspaceTabs(state) {
            persistActiveWorkspaceTabs(state)
        },
        async updateWorkspaceNameInIndexedDB(_state, { workspaceId, name }) {
            await updateWorkspace(workspaceId, { name }, true)
        },
        detachTab(state, tab) {
            state.detachedTabs.push(tab)
        },
        addConsoleLog(state, log: string) {
            state.consoleLogs.push(log)
        },
        clearConsoleLogs(state) {
            state.consoleLogs = []
        },
        completeCollectionRunner(state) {
            state.collectionRunner.isRunning = false
        },
        abortCollectionRunner(state) {
            state.collectionRunner.isRunning = false
            state.collectionRunner.results.forEach(result => {
                if (result.status === 'pending' || result.status === 'running') {
                    result.status = 'error'
                    result.error = 'Cancelled'
                }
            })
        },
        resetCollectionRunner(state) {
            state.collectionRunner = {
                isRunning: false,
                sourceId: null,
                sourceName: null,
                allRequests: [],
                selectedRequests: [],
                currentRequestIndex: 0,
                currentIteration: 1,
                totalIterations: 1,
                delayMs: 0,
                results: [],
                abortController: null,
                continueOnError: true,
                startTime: null,
                currentRequestId: null
            }
        },
        advanceCollectionRunnerProgress(state, payload: { requestIndex: number, iteration: number }) {
            state.collectionRunner.currentRequestIndex = payload.requestIndex
            state.collectionRunner.currentIteration = payload.iteration
        },
        startCollectionRunnerRequest(state, payload: { resultIndex: number, requestId: string }) {
            state.collectionRunner.results[payload.resultIndex].status = 'running'
            state.collectionRunner.currentRequestId = payload.requestId
        },
        completeCollectionRunnerRequest(state, payload: {
            resultIndex: number,
            status: 'success' | 'error',
            timeTaken: number,
            statusCode?: number,
            url?: string,
            responseSize?: number,
            testResults?: any[],
            error?: string
        }) {
            const result = state.collectionRunner.results[payload.resultIndex]
            result.status = payload.status
            result.timeTaken = payload.timeTaken
            if (payload.statusCode !== undefined) {
                result.statusCode = payload.statusCode
            }
            if (payload.url !== undefined) {
                result.url = payload.url
            }
            if (payload.responseSize !== undefined) {
                result.responseSize = payload.responseSize
            }
            if (payload.testResults !== undefined) {
                result.testResults = payload.testResults
            }
            if (payload.error !== undefined) {
                result.error = payload.error
            }
            state.collectionRunner.currentRequestId = null
        },
    },
    actions: {
        addTab(context, tab) {
            const id = tab._id

            const existingTab = context.state.tabs.find(tabItem => tabItem._id === id)

            const detachedTab = context.state.detachedTabs.find(detachedTab => detachedTab._id === id)
            if(!existingTab && detachedTab?._type === 'socket') {
                // a socket's tab its own window showed, as moving it there kept it, so its connections, which add what
                // they receive to it, go on showing in the tab. It takes the name the sidebar has, which a rename made
                // while the window was open changed only there. The window's tab of any other item misses more changes
                // made elsewhere, such as a folder's headers edited in its settings, so it gets a fresh copy below
                detachedTab.name = tab.name
                context.state.detachedTabs = context.state.detachedTabs.filter(tab => tab._id !== id)
                context.state.tabs.push(detachedTab)
                setActiveTab(context.state, context.state.tabs[context.state.tabs.length - 1])
            } else if(!existingTab) {
                // remove from detached tabs if it exists there
                context.state.detachedTabs = context.state.detachedTabs.filter(detachedTab => detachedTab._id !== id)

                const tabCopy = JSON.parse(JSON.stringify(tab))

                if('body' in tab) {
                    if('params' in tab.body) {
                        const params: RequestParam[] = []
                        for(const param of tab.body.params) {
                            const paramExtracted = { ...param }
                            if('files' in paramExtracted) {
                                paramExtracted.files = [...paramExtracted.files]
                            }
                            params.push(paramExtracted)
                        }
                        tabCopy.body.params = params
                    }

                    if('fileName' in tab.body) {
                        tabCopy.body.fileName = tab.body.fileName
                    }
                }
                context.state.tabs.push(tabCopy)
                setActiveTab(context.state, tabCopy)
            } else {
                setActiveTab(context.state, existingTab)
            }

            nextTick(() => {
                const activeTabElement = document.querySelector(`.tabs-container > div[data-id="${id}"]`)
                activeTabElement?.scrollIntoView()
            })

            context.dispatch('reloadTabEnvironmentResolved')
        },
        setActiveTab(context, tab) {
            setActiveTab(context.state, tab, true)
            context.dispatch('reloadTabEnvironmentResolved')
        },
        async deleteCollectionItem(context, collectionItem) {
            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            // the workspace the delete started in, as another one opened while it waits may have items at the same paths
            const workspaceId = context.state.activeWorkspace._id
            const childIds = getChildIds(context.state.collection, collectionItem._id)
            // a save of an item still running ends before its file goes, and one asked for meanwhile, such as by a
            // connected socket's tab as messages arrive, is dropped. Before any wait, as a reload may move the entries to
            // new ids during one, and they then say what the items are called when the delete ends
            const deleting = childIds.map(id => getItemEntry(workspaceId, id))
            deleting.forEach(entry => entry.deleting = true)
            // the items stay, so a save dropped while the delete waited, such as of a socket's latest messages, goes out
            const keepItems = () => deleting.forEach(entry => {
                entry.deleting = false
                const dropped = entry.savedWhileDeleting
                entry.savedWhileDeleting = null
                if(dropped && entry.generation > dropped.generation) {
                    reportItemChangedOutside(context, dropped.object as CollectionItem)
                } else if(dropped) {
                    context.dispatch('persistCollectionItem', dropped.object)
                }
            })
            // first, so a call that ends meanwhile saves no response for a deleted item
            forgetGrpcCallsForItems(collectionItem.workspaceId, childIds)
            let result: Awaited<ReturnType<typeof deleteCollectionsByIds>>
            try {
                await deleteResponsesByCollectionIds(collectionItem.workspaceId, childIds)
                await deletePluginsByCollectionIds(collectionItem.workspaceId, childIds)
                if(context.state.activeWorkspace?._id === workspaceId) {
                    context.state.plugins.workspace = context.state.plugins.workspace.filter(plugin => childIds.includes(plugin.collectionId) === false)
                }
                result = await holdUnloadWhile(Promise.all(childIds.map(id => itemWritesSettled(workspaceId, id))).then(() => deleteCollectionsByIds(workspaceId, childIds)))
            } catch(error) {
                keepItems()
                throw error
            }

            if(result.error) {
                keepItems()
                emitter.emit('error', result.error)
                return
            }
            // the ids the items have now, as a reload that read before the delete, such as one a rename asked for, may
            // have moved them to new ones while it waited
            const deletedIds = deleting.map(entry => entry.id)
            forgetItems(workspaceId, [...deletedIds, ...deletedIds.map(environmentsKey)])
            noteItemsDeleted(workspaceId, deletedIds)

            // the sidebar, tabs and responses shown now are another workspace's, and this one's are loaded again when
            // it is opened
            if(context.state.activeWorkspace?._id !== workspaceId) {
                return
            }

            deletedIds.forEach(deletedId => removeFromTree(context.state.collectionTree, '_id', deletedId))

            deletedIds.forEach(childId => {
                const detachedTab = context.state.detachedTabs.find(tab => tab._id === childId)
                if(detachedTab) {
                    context.commit('closeDetachedTab', detachedTab)
                }
                context.commit('closeTab', childId)
                // clear unneeded response cache
                if(childId in context.state.responses) {
                    dropResponseChunkTimes(context.state, context.state.responses[childId])
                    delete context.state.responses[childId]
                    delete context.state.requestResponses[childId]
                    delete context.state.requestResponseStatus[childId]
                }
                delete context.state.requestResponseStreams[childId]
                delete context.state.extractPathInputs[childId]
            })
            context.state.collection = context.state.collection.filter(item => deletedIds.includes(item._id) === false)

            if(collectionItem._type === 'request_group') {
                emitter.emit('request_group', 'deleted')
            }

            if(deletedIds.length > 0) {
                persistActiveWorkspaceTabs(context.state)
            }
        },
        // A change to an open item, saved whole. The version of its file goes with the save, so a file changed outside
        // Restfox since is not written over: the workspace reloads and the user is told the change was not saved
        persistCollectionItem(context, collectionItem) {
            const state = context.state

            if(state.activeTab && state.activeTab._id === collectionItem._id) {
                if(state.skipPersistingActiveTab) {
                    console.log('persistCollectionItem: skipPersistingActiveTab is true, so skipping')
                    state.skipPersistingActiveTab = false
                    return
                }
            }

            console.log('persistCollectionItem', collectionItem._id)

            const workspaceId = collectionItem.workspaceId
            // the entry as asked for, which a rename meanwhile moves to the item's new id
            const entry = getItemEntry(workspaceId, collectionItem._id)
            queueWholeItemSave(entry, collectionItem, async(collectionItem, generation, sent) => {
                if(entry.deleting) {
                    entry.savedWhileDeleting = { object: collectionItem, generation }
                    return
                }
                // a reload replaced the item since this save was asked for, as its file changed outside Restfox
                if(entry.generation > generation) {
                    reportItemChangedOutside(context, collectionItem)
                    return
                }

                // the item as it is when the save starts, which takes in every change made while an earlier save ran
                const collectionItemToSave = JSON.parse(JSON.stringify(collectionItem))

                if('body' in collectionItem && 'params' in collectionItem.body) {
                    const params: RequestParam[] = []
                    for(const param of collectionItem.body.params) {
                        const paramExtracted = { ...param }
                        if('files' in paramExtracted) {
                            paramExtracted.files = [...paramExtracted.files].filter(file => file instanceof File)
                        }
                        params.push(paramExtracted)
                    }
                    collectionItemToSave.body.params = params
                }

                if('body' in collectionItem && 'fileName' in collectionItem.body) {
                    collectionItemToSave.body.fileName = toRaw(collectionItem.body.fileName)
                }

                let result: UpdateCollectionResult
                try {
                    result = await updateCollection(workspaceId, collectionItem._id, collectionItemToSave, entry.version, sent)
                } catch(error) {
                    reportItemSaveFailure(collectionItem, error instanceof Error ? error.message : String(error))
                    return
                }

                if(result.changedOutside) {
                    reportItemChangedOutside(context, collectionItem)
                    return
                }

                if(result.error) {
                    reportItemSaveFailure(collectionItem, result.error)
                    return
                }

                itemsWithFailedSaveShown.delete(toRaw(collectionItem))
                itemsWithRefusedSaveShown.delete(toRaw(collectionItem))
                if(result.version !== undefined) {
                    setItemVersion(entry, result.version)
                }
            }, collectionItem => reportItemChangedOutside(context, collectionItem))
        },
        // A Get Token or Refresh Token reply, saved into the item clicked, whatever is shown when it arrives, in its own
        // workspace. clicked is the item's entry taken at the click, which a reload that finds the item renamed moves to
        // its new id. Returns whether the tokens were saved
        async saveOAuthTokens(context, { workspaceId, clicked, name, tokens }: { workspaceId: string, clicked: ItemFileEntry, name: string, tokens: OAuthTokens }): Promise<boolean> {
            const notSaved = (message: string) => {
                console.warn(message)
                emitter.emit('error', message)
                return false
            }
            // also when the delete then fails, so the user knows to ask again
            const deletedMessage = `${name} was being deleted, so its token was not saved.`
            if(clicked.deleting) {
                return notSaved(deletedMessage)
            }
            // a load forgets a browser workspace's entries, and those of files it did not read, such as one that came
            // back after a reload missed it
            const entry = peekItemEntry(workspaceId, clicked.id) === clicked ? clicked : getItemEntry(workspaceId, clicked.id)
            // after every save of the item asked for before it, and a load or reload of its workspace waits for it
            return enqueueItemWrite(entry, async(entry, sent) => {
                if(entry.deleting) {
                    sent()
                    return notSaved(deletedMessage)
                }
                // closed or deleted from the workspace list while the reply was awaited
                if(!context.state.workspaces.some(workspace => workspace._id === workspaceId)) {
                    sent()
                    return notSaved(`${name}'s workspace was removed, so its token was not saved.`)
                }
                // read here, as a reload may have moved the entry while the write waited
                let result: UpdateCollectionResult
                try {
                    result = await saveOAuthTokens(workspaceId, entry.id, tokens, sent)
                } catch(error) {
                    result = { error: error instanceof Error ? error.message : String(error) }
                }
                if(result.changedOutside) {
                    if(context.state.activeWorkspace?._id === workspaceId) {
                        context.dispatch('refreshWorkspace')
                    }
                    return notSaved(`${name} no longer exists, so its token was not saved.`)
                }
                if(result.error) {
                    const message = `The token for ${name} could not be saved: ${result.error}`
                    console.error(message)
                    emitter.emit('error', message)
                    return false
                }
                if(result.notOAuth2) {
                    // the page still shows OAuth 2.0, so the auth changed outside Restfox or in another browser tab, which the
                    // reload shows. One the user changed here is already shown
                    if(context.state.activeWorkspace?._id === workspaceId && itemObjectsForId(context.state, workspaceId, entry.id).some(object => object.authentication?.type === 'oauth2')) {
                        context.dispatch('refreshWorkspace')
                    }
                    return notSaved(`${name} no longer uses OAuth 2.0, so its token was not saved.`)
                }
                // the objects take the tokens only where the page held the version the file had before, as one held from
                // another version would be refused when saved whole. The file then changed outside Restfox, and the
                // reload brings the tokens with that change
                let held = entry.version === null || result.version === undefined
                if(!held && entry.version === result.versionBefore) {
                    setItemVersion(entry, result.version!)
                    held = true
                }
                if(!held) {
                    if(entry.version !== result.version && context.state.activeWorkspace?._id === workspaceId) {
                        context.dispatch('refreshWorkspace')
                    }
                    return true
                }
                // read again, as a reload that did not wait for this write may have moved the entry and the objects
                // while it ran. Set here, before the step ends, so a whole save queued behind it sends them
                const objects = itemObjectsForId(context.state, workspaceId, entry.id)
                const activeTab = toRaw(context.state.activeTab)
                let activeTabSet = false
                for(const object of objects) {
                    if(object.authentication?.type === 'oauth2') {
                        // the active tab now holds what storage holds, so its watcher does not save it whole, which in a
                        // browser workspace would write back what another browser tab saved meanwhile
                        if(toRaw(object) === activeTab) {
                            context.state.skipPersistingActiveTab = true
                            activeTabSet = true
                        }
                        setOAuthTokens(object.authentication, tokens)
                    }
                }
                if(activeTabSet) {
                    clearSkipPersistingActiveTabAfterUpdate(context.state)
                }
                // the workspace shown has no item of that id, such as one renamed by a reload the page gave up when
                // another workspace was opened: the reload finds it, with the version the write gave its file
                if(objects.length === 0 && result.version !== undefined && context.state.activeWorkspace?._id === workspaceId) {
                    context.dispatch('refreshWorkspace')
                }
                return true
            })
        },
        async duplicateCollectionItem(context, collectionItem) {
            const newCollectionItem = structuredClone(collectionItem)

            const oldNewIdMapping: Record<string, string> = {}

            const newCollectionItemId = nanoid()
            oldNewIdMapping[collectionItem._id] = newCollectionItemId
            newCollectionItem._id = newCollectionItemId

            if(collectionItem._type === 'request_group') {
                generateNewIdsForTreeItemChildren(newCollectionItem, oldNewIdMapping)
            }

            const collectionItemsToSave: CollectionItem[] = flattenTree([newCollectionItem])
            const result = await createCollections(collectionItem.workspaceId, collectionItemsToSave)

            reportEnvironmentsErrors(result)

            if(result.error) {
                emitter.emit('error', result.error)
                return result
            }

            const idMap = new Map<string, string>()

            result.results.forEach((collectionItemResult) => {
                if(collectionItemResult.oldCollectionId && collectionItemResult.newCollectionId) {
                    idMap.set(collectionItemResult.oldCollectionId, collectionItemResult.newCollectionId)
                }
            })

            if(idMap.size > 0) {
                collectionItemsToSave.forEach((collectionItemToSave) => {
                    collectionItemToSave._id = idMap.get(collectionItemToSave._id) ?? collectionItemToSave._id
                    if(collectionItemToSave.parentId) {
                        collectionItemToSave.parentId = idMap.get(collectionItemToSave.parentId) ?? collectionItemToSave.parentId
                    }
                })

                const recursivelyUpdateIdsAndParentIds = (collectionItem: CollectionItem) => {
                    collectionItem._id = idMap.get(collectionItem._id) ?? collectionItem._id
                    if(collectionItem.parentId) {
                        collectionItem.parentId = idMap.get(collectionItem.parentId) ?? collectionItem.parentId
                    }
                    if(collectionItem.children) {
                        collectionItem.children.forEach(recursivelyUpdateIdsAndParentIds)
                    }
                }

                recursivelyUpdateIdsAndParentIds(newCollectionItem)
            }

            result.results.forEach(collectionItemResult => {
                if(collectionItemResult.newCollectionId) {
                    dropObjectsReplacedByCreate(context, collectionItem.workspaceId, collectionItemResult.newCollectionId)
                    noteItemCreated(collectionItem.workspaceId, collectionItemResult.newCollectionId)
                    if(collectionItemResult.environmentsVersion !== undefined) {
                        setItemVersion(getItemEntry(collectionItem.workspaceId, environmentsKey(collectionItemResult.newCollectionId)), collectionItemResult.environmentsVersion)
                    }
                }
                if(collectionItemResult.newCollectionId && collectionItemResult.version !== undefined) {
                    setItemVersion(getItemEntry(collectionItem.workspaceId, collectionItemResult.newCollectionId), collectionItemResult.version)
                }
            })
            context.state.collection = context.state.collection.concat(collectionItemsToSave)

            if(collectionItem.parentId) {
                const parentCollection = findItemInTreeById(context.state.collectionTree, collectionItem.parentId)
                if(parentCollection === null) {
                    throw new Error('Parent collection not found')
                }
                if(parentCollection.children === undefined) {
                    throw new Error('Parent collection children not found')
                }
                const childIndex = parentCollection.children.findIndex(item => item._id === collectionItem._id)
                parentCollection.children.splice(childIndex + 1, 0, newCollectionItem)
                placeInSortOrder(parentCollection.children, childIndex + 1).forEach(item => {
                    mergeIntoItemFile(context, item, { sortOrder: item.sortOrder }).then(reportUpdateError)
                })
            } else {
                const childIndex = context.state.collectionTree.findIndex(item => item._id === collectionItem._id)
                context.state.collectionTree.splice(childIndex + 1, 0, newCollectionItem)
                placeInSortOrder(context.state.collectionTree, childIndex + 1).forEach(item => {
                    mergeIntoItemFile(context, item, { sortOrder: item.sortOrder }).then(reportUpdateError)
                })
            }

            const collectionIds = getChildIds(context.state.collection, collectionItem._id)

            const plugins: Plugin[] = []

            context.state.plugins.workspace.forEach(plugin => {
                if(collectionIds.includes(plugin.collectionId)) {
                    let newCollectionId = oldNewIdMapping[plugin.collectionId]
                    if(idMap.size > 0 && idMap.has(newCollectionId)) {
                        newCollectionId = idMap.get(newCollectionId) as string
                    }
                    const newPlugin = JSON.parse(JSON.stringify(plugin))
                    newPlugin._id = nanoid()
                    newPlugin.collectionId = newCollectionId
                    newPlugin.createdAt = new Date().getTime()
                    newPlugin.updatedAt = new Date().getTime()
                    plugins.push(newPlugin)
                }
            })

            if(plugins.length > 0) {
                // the item is saved, so a failed script copy is reported and the duplicate still opens
                try {
                    await createPlugins(plugins, collectionItem.workspaceId)
                    context.state.plugins.workspace = context.state.plugins.workspace.concat(plugins)
                } catch(error: any) {
                    emitter.emit('error', error.message)
                }
            }

            if(newCollectionItem._type === 'request' || newCollectionItem._type === 'socket' || newCollectionItem._type === 'grpc') {
                context.dispatch('addTab', newCollectionItem)
            }

            if(newCollectionItem._type === 'request_group') {
                emitter.emit('request_group', 'added')
            }

            return result
        },
        async createCollectionItem(context, payload) {
            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            let newCollectionItem: CollectionItem | null = null

            if(payload.type === 'request') {
                newCollectionItem = {
                    _id: nanoid(),
                    _type: 'request',
                    name: payload.name,
                    method: payload.method,
                    body: payload.body ? payload.body : {
                        mimeType: payload.mimeType
                    },
                    parentId: payload.parentId,
                    workspaceId: context.state.activeWorkspace._id,
                    url: payload.url || ''
                }

                if(payload.headers) {
                    newCollectionItem['headers'] = [...payload.headers]
                }
            }

            if(payload.type === 'socket') {
                newCollectionItem = {
                    _id: nanoid(),
                    _type: 'socket',
                    name: payload.name,
                    parentId: payload.parentId,
                    workspaceId: context.state.activeWorkspace._id
                }
            }

            if(payload.type === 'grpc') {
                newCollectionItem = {
                    _id: nanoid(),
                    _type: 'grpc',
                    name: payload.name,
                    url: '',
                    body: {
                        mimeType: 'application/json',
                        text: '{}'
                    },
                    grpc: {},
                    parentId: payload.parentId,
                    workspaceId: context.state.activeWorkspace._id
                }
            }

            if(payload.type === 'request_group') {
                newCollectionItem = {
                    _id: nanoid(),
                    _type: 'request_group',
                    name: payload.name,
                    children: [],
                    parentId: payload.parentId,
                    workspaceId: context.state.activeWorkspace._id
                }
            }

            if (newCollectionItem === null) {
                throw new Error('Invalid collection item type')
            }

            const result = await createCollection(context.state.activeWorkspace._id, newCollectionItem)

            if(result.error) {
                emitter.emit('error', result.error)
                return result
            }

            if(result.newCollectionId) {
                newCollectionItem._id = result.newCollectionId
            }

            dropObjectsReplacedByCreate(context, newCollectionItem.workspaceId, newCollectionItem._id)
            noteItemCreated(newCollectionItem.workspaceId, newCollectionItem._id)
            if(result.environmentsVersion !== undefined) {
                setItemVersion(getItemEntry(newCollectionItem.workspaceId, environmentsKey(newCollectionItem._id)), result.environmentsVersion)
            }
            if(result.version !== undefined) {
                setItemVersion(getItemEntry(newCollectionItem.workspaceId, newCollectionItem._id), result.version)
            }

            context.state.collection.push(newCollectionItem)

            if(newCollectionItem.parentId) {
                const parentCollection = findItemInTreeById(context.state.collectionTree, newCollectionItem.parentId)
                if(parentCollection === null) {
                    throw new Error('Parent collection not found')
                }
                if(parentCollection.children === undefined) {
                    throw new Error('Parent collection children not found')
                }
                parentCollection.children.splice(0, 0, newCollectionItem)
                placeInSortOrder(parentCollection.children, 0).forEach(item => {
                    mergeIntoItemFile(context, item, { sortOrder: item.sortOrder }).then(reportUpdateError)
                })
            } else {
                context.state.collectionTree.splice(0, 0, newCollectionItem)
                placeInSortOrder(context.state.collectionTree, 0).forEach(item => {
                    mergeIntoItemFile(context, item, { sortOrder: item.sortOrder }).then(reportUpdateError)
                })
            }

            if(payload.type === 'request' || payload.type === 'socket' || payload.type === 'grpc') {
                context.dispatch('addTab', newCollectionItem)
            }

            if(payload.type === 'request_group') {
                emitter.emit('request_group', 'added')
            }

            return result
        },
        async reorderCollectionItem(context, payload) {
            if(payload.from.id === payload.to.id) { // don't allow an item to be dropped onto itself
                return
            }

            // don't allow an item to be dropped into its children
            if(isFirstIdIndirectOrDirectParentOfSecondIdInTree(context.state.collectionTree, payload.from.id, payload.to.id)) {
                return
            }

            // the folder the item goes into: the one dropped on, for its lower half (the pink highlight), the list's own for
            // a list's padding, or else the one the sidebar shows the item dropped beside in
            const droppedBeside = payload.to.id === undefined ? undefined : shownInSidebar(context.state.collectionTree, payload.to.id)
            const targetParentId: string | null = payload.to.type === 'request_group' && payload.to.cursorPosition === 'bottom'
                ? payload.to.id
                : droppedBeside
                    ? droppedBeside.folderId
                    : payload.to.parentId ?? null

            // don't allow an item to be dropped into its own nested list or a descendant's nested list
            if(isDropIntoOwnSubtree(context.state.collectionTree, payload.from.id, targetParentId ?? undefined)) {
                return
            }

            const workspaceId = context.state.activeWorkspace?._id

            let sourceParentCollection = shownInSidebar(context.state.collectionTree, payload.from.id)?.list
            let targetParentCollection = !targetParentId ? context.state.collectionTree : findItemInTreeById(context.state.collectionTree, targetParentId)?.children

            if(context.state.activeWorkspace?._type === 'file') {
                if(sourceParentCollection === targetParentCollection) {
                    sourceParentCollection = structuredClone(toRaw(sourceParentCollection)?.map(item => toRaw(item)))
                    // we do this because when we move an item within the same parent,
                    // if both variables don't reference the same array, the item will get doubled in
                    // 2nd array - since we only splice 1 the item from the first array
                    // causing sortOrder update to have duplicates for the reordered item
                    targetParentCollection = sourceParentCollection
                } else {
                    sourceParentCollection = structuredClone(toRaw(sourceParentCollection)?.map(item => toRaw(item)))
                    targetParentCollection = structuredClone(toRaw(targetParentCollection)?.map(item => toRaw(item)))
                }
            }

            if (!sourceParentCollection || !targetParentCollection) {
                throw new Error('Source or target parent collection not found')
            }

            const sourceIndex = sourceParentCollection.findIndex(item => item._id === payload.from.id)
            const sourceItem = sourceParentCollection[sourceIndex]
            // the folder each open object of the item is in before the move, taken before any of them changes
            const movedObjects = itemObjectsForId(context.state, sourceItem.workspaceId, sourceItem._id).map(object => ({ object, parentId: object.parentId }))
            sourceParentCollection.splice(sourceIndex, 1)
            sourceItem.parentId = targetParentId

            const targetIndex = computeTargetIndex(targetParentCollection, {
                id: payload.to.id,
                type: payload.to.type,
                cursorPosition: payload.to.cursorPosition,
            })
            targetParentCollection.splice(targetIndex, 0, sourceItem)

            // every open copy too, such as the item's tab, which saves whole when the sort order merges reach it and
            // would otherwise write its old folder back in a browser workspace
            for(const { object } of movedObjects) {
                object.parentId = sourceItem.parentId
            }
            // A move the storage refused leaves the item where it is, so its open copies go on inheriting from there, and
            // the sidebar shows it there again, as a browser workspace moved the sidebar's own object. A refusal for a
            // change outside Restfox, such as of a folder another window deleted, reloads the workspace shown
            const putBack = (changedOutside = false) => {
                movedObjects.forEach(({ object, parentId }) => object.parentId = parentId)
                if(context.state.activeWorkspace?._id === workspaceId) {
                    context.commit('setCollection', context.state.collection)
                    if(changedOutside) {
                        context.dispatch('refreshWorkspace')
                    }
                }
            }

            let result: UpdateCollectionResult
            try {
                result = await holdUnloadWhile(itemWritesSettled(sourceItem.workspaceId, sourceItem._id).then(() => updateCollection(sourceItem.workspaceId, sourceItem._id, { parentId: sourceItem.parentId })))
            } catch(error) {
                putBack()
                throw error
            }

            if(result.error) {
                putBack(result.changedOutside)
                emitter.emit('error', result.error)
                return
            }

            // where the item went in, as the drop's index is -1 for the upper half of a folder's list beside its items,
            // which puts it before the last one. Not there when a later move in a browser workspace, which moves the
            // sidebar's own lists, took it elsewhere while this one's write ran, and that move places it
            const placedIndex = targetParentCollection.indexOf(sourceItem)
            const sortOrderResults = placedIndex === -1 ? [] : await Promise.all(placeInSortOrder(targetParentCollection, placedIndex).map(item => mergeIntoItemFile(context, item, { sortOrder: item.sortOrder })))
            sortOrderResults.forEach(reportUpdateError)

            // the reload reads the workspace shown, which the user may have left while the files were written
            if(context.state.activeWorkspace?._id !== workspaceId) {
                return
            }

            if(context.state.activeWorkspace?._type === 'file') {
                // the sidebar shows the move at once, from the folder and sort order just saved, as a file workspace moved
                // copies of its lists, and a drag made before the reload ends is placed from what the sidebar shows
                context.commit('setCollection', context.state.collection)
                context.dispatch('refreshWorkspace')
            } else {
                context.dispatch('refreshWorkspaceTabs')
            }
        },
        async loadGlobalPlugins(context) {
            context.state.plugins.global = await getGlobalPlugins()
        },
        async saveRequestScript(context, { collectionId, code, basedOn, typedInWorkspaceId }: {
            collectionId: string,
            code: { pre_request: string, post_request: string },
            // the script's code when the text was typed, which a reload since may have replaced, and null when the page
            // knew of no script then, so a script found since is not written over
            basedOn?: { pre_request: string, post_request: string } | null,
            typedInWorkspaceId?: string,
        }) {
            // the workspace was left before the save went out, and another can hold a script of the same id
            if(typedInWorkspaceId !== undefined && context.state.activeWorkspace?._id !== typedInWorkspaceId) {
                console.warn('A script edit made just before leaving its workspace was not saved')
                return false
            }

            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            const workspaceId = context.state.activeWorkspace._id
            const scriptPlugins = context.state.plugins.workspace.filter(plugin => {
                return plugin.collectionId === collectionId && plugin.type === 'script'
            })
            const [scriptPlugin, ...duplicateScriptPlugins] = scriptPlugins

            const scriptCode = {
                pre_request: code.pre_request,
                post_request: code.post_request,
            }
            const updatedAt = new Date().getTime()

            try {
                if(scriptPlugin && !scriptPluginsNotSaved.has(scriptPlugin._id)) {
                    const previousCode = scriptPlugin.code
                    const expectedCode = JSON.parse(JSON.stringify(basedOn === undefined ? previousCode : basedOn))
                    // at once, as the base of the next edit is the text this save leaves in the file
                    scriptPlugin.code = scriptCode
                    noteScriptSaveAsked(scriptPlugin._id)
                    let result
                    try {
                        // one save of a script at a time, as each is checked against the one before it
                        result = await enqueueItemWrite(getItemEntry(workspaceId, scriptWriteKey(scriptPlugin._id)), () => updatePlugin(scriptPlugin._id, {
                            name: null,
                            code: scriptCode,
                            workspaceId: scriptPlugin.workspaceId,
                            updatedAt,
                        }, workspaceId, collectionId, expectedCode))
                    } catch(error) {
                        putBackScriptCode(scriptPlugin, scriptCode, previousCode)
                        throw error
                    }

                    if(result?.changedOutside) {
                        scriptChangedOutside(workspaceId)
                        return false
                    }

                    scriptPlugin.name = null
                    scriptPlugin.updatedAt = updatedAt
                } else if(scriptPlugin) {
                    scriptPlugin.code = scriptCode
                    noteScriptSaveAsked(scriptPlugin._id)
                    scriptPlugin.updatedAt = updatedAt
                    // marked saved before the wait, as a first create is, so another edit meanwhile updates it
                    scriptPluginsNotSaved.delete(scriptPlugin._id)
                    try {
                        await enqueueItemWrite(getItemEntry(workspaceId, scriptWriteKey(scriptPlugin._id)), () => createPlugin(toRaw(scriptPlugin), workspaceId))
                    } catch(error) {
                        scriptPluginsNotSaved.add(scriptPlugin._id)
                        throw error
                    }
                } else {
                    const newPlugin: Plugin = {
                        _id: nanoid(),
                        type: 'script',
                        name: null,
                        code: scriptCode,
                        workspaceId: null,
                        collectionId,
                        enabled: true,
                        createdAt: updatedAt,
                        updatedAt,
                    }

                    // Reserve the script plugin before persistence so another edit cannot create a
                    // second plugin while the filesystem write is still in progress.
                    context.state.plugins.workspace.push(newPlugin)
                    noteScriptSaveAsked(newPlugin._id)
                    try {
                        await enqueueItemWrite(getItemEntry(workspaceId, scriptWriteKey(newPlugin._id)), () => createPlugin(newPlugin, workspaceId))
                    } catch(error) {
                        scriptPluginsNotSaved.add(newPlugin._id)
                        throw error
                    }
                }

                for(const duplicatePlugin of duplicateScriptPlugins) {
                    await deletePlugin(duplicatePlugin._id, workspaceId, collectionId)
                    context.state.plugins.workspace = context.state.plugins.workspace.filter(plugin => plugin._id !== duplicatePlugin._id)
                }
                return true
            } catch(error: any) {
                emitter.emit('error', error.message)
                return false
            }
        },
        async getEnvironmentForRequest(context, { collectionItem, includeSelf = false, mode, ...options }): Promise<{
            environment: any,
            parentHeaders: Record<string, string[]>,
            parentAuthentication?: RequestAuthentication,
            requestParentArray: CollectionItem[]
        }> {
            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            let requestParentArray: CollectionItem[] = []
            getAllParents(context.state.collection, requestParentArray, collectionItem)
            requestParentArray = requestParentArray.reverse()

            if(collectionItem._type === 'request_group' && includeSelf) {
                requestParentArray.push(collectionItem)
            }

            const { environment, parentHeaders, parentAuthentication } = await getEnvironmentForRequest(context.state.activeWorkspace, requestParentArray, mode === 'send' ? 'send' : 'display', options)

            return { environment, parentHeaders, parentAuthentication, requestParentArray }
        },
        async saveResponse(context, { workspaceId, collectionId, response }) {
            if(response._id) {
                const responseToSave = structuredClone(toRaw(response))

                if(context.state.activeWorkspace?._id === workspaceId && collectionId in context.state.responses === false) {
                    await loadResponses(context.state, collectionId)
                }

                // such as a gRPC call that ended after its workspace was left. The history in memory is the open
                // workspace's, where another file workspace's item can have the same id
                if(context.state.activeWorkspace?._id !== workspaceId) {
                    await createResponse(workspaceId, structuredClone(responseToSave))
                    const responsesSaved = await getResponsesByCollectionId(workspaceId, collectionId)
                    if(responsesSaved.length > constants.DEFAULT_LIMITS.RESPONSE_HISTORY) {
                        await deleteResponsesByIds(workspaceId, collectionId, responsesSaved.slice(constants.DEFAULT_LIMITS.RESPONSE_HISTORY).map(responseItem => responseItem._id))
                    }
                    return
                }

                context.state.responses[collectionId].unshift(responseToSave)
                if(context.state.responses[collectionId].length > constants.DEFAULT_LIMITS.RESPONSE_HISTORY) {
                    const responsesToDelete = context.state.responses[collectionId].splice(constants.DEFAULT_LIMITS.RESPONSE_HISTORY)
                    dropResponseChunkTimes(context.state, responsesToDelete)
                    const responseIdsToDelete = responsesToDelete.map(responseItem => responseItem._id)
                    await deleteResponsesByIds(workspaceId, responsesToDelete[0].collectionId, responseIdsToDelete)
                }
                await createResponse(workspaceId, structuredClone(responseToSave))
            }
        },
        // The user's Send passes cancelEarlierSends, so a send still running on the tab, which no control could reach
        // once this one shows, stops and is not saved. Other sends, such as Send with interval and response tags,
        // may overlap and each one is saved
        async sendRequest(context, payload: CollectionItem | { collectionItem: CollectionItem, cancelEarlierSends: boolean }) {
            const { collectionItem: activeTab, cancelEarlierSends } = 'collectionItem' in payload ? payload : { collectionItem: payload, cancelEarlierSends: false }
            const workspaceId = activeTab.workspaceId
            // as it is at the click, as its environment may take a while to resolve, such as a folder's response tag
            const requestAtClick = copyRequestForSend(activeTab)

            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            const sendStartedAt = Date.now()
            const tabId = activeTab._id

            const tabSends = runningSends.get(tabId) ?? new Set<AbortController>()
            runningSends.set(tabId, tabSends)
            if(cancelEarlierSends) {
                tabSends.forEach(earlierSend => {
                    markSendReplaced(earlierSend.signal)
                    earlierSend.abort()
                })
            }

            // the newest send owns the tab's status, response and live view, an earlier one still arriving is only saved
            const abortController = new AbortController()
            tabSends.add(abortController)
            context.state.requestAbortController[tabId] = abortController
            const isNewestSend = () => context.state.requestAbortController[tabId] === abortController
            delete context.state.requestResponseStreams[tabId]
            context.state.requestResponseStatus[tabId] = 'loading'

            let environmentResolved: RequestEnvironment
            try {
                environmentResolved = await resolveEnvironmentForRequest(context, requestAtClick, 'send')
            } catch(error: any) {
                console.error(error)
                tabSends.delete(abortController)
                if(tabSends.size === 0) {
                    runningSends.delete(tabId)
                }
                const response = {
                    status: null,
                    statusText: 'Error',
                    error: error?.cause === 'display-error' ? `Error: ${error.message}` : 'Error: Request failed',
                }
                if(isNewestSend()) {
                    if(context.state.activeWorkspace?._id === workspaceId) {
                        context.state.requestResponses[tabId] = response
                    }
                    if(context.state.requestResponseStatus[tabId] === 'loading') {
                        context.state.requestResponseStatus[tabId] = 'loaded'
                    }
                }
                return response
            }
            const { environment, parentHeaders, parentAuthentication, requestParentArray } = environmentResolved

            const setEnvironmentVariableWrapper = (objectPath: string, value: string, scope: 'workspace' | 'folder' = 'workspace', pluginCollectionId?: string | null) => {
                setObjectPathValue(environment, objectPath, value)
                return setRequestEnvironmentVariable(context, workspaceId, activeTab, objectPath, value, scope, pluginCollectionId)
            }

            const globalPlugins: Plugin[] = []
            const workspacePlugins: Plugin[] = []
            const requestGroupPlugins: Plugin[] = []
            const requestPlugins: Plugin[] = [];

            (context.getters.enabledPlugins as Plugin[]).forEach(enabledPlugin => {
                if(!enabledPlugin.workspaceId && !enabledPlugin.collectionId) {
                    globalPlugins.push(enabledPlugin)
                }

                if(context.state.activeWorkspace !== null && enabledPlugin.workspaceId === context.state.activeWorkspace._id && enabledPlugin.collectionId === null) {
                    workspacePlugins.push(enabledPlugin)
                }

                if(enabledPlugin.collectionId !== null && requestParentArray.map(collectionItem => collectionItem._id).includes(enabledPlugin.collectionId)) {
                    requestGroupPlugins.push(enabledPlugin)
                }

                if(enabledPlugin.collectionId === activeTab._id) {
                    requestPlugins.push(enabledPlugin)
                }
            })

            const enabledPlugins = [
                ...globalPlugins,
                ...workspacePlugins,
                ...requestGroupPlugins,
                ...requestPlugins
            ]

            // an earlier send on this tab that is still arriving, such as one from Send with interval, must not write into this one
            const sendId = nanoid()
            const currentStream = (): ResponseStream | undefined => {
                const stream = context.state.requestResponseStreams[tabId]
                return stream?.sendId === sendId ? stream : undefined
            }

            // kept here as well as in the stream entry, so the arrival times survive a newer send replacing the entry
            const chunkEnds: number[] = []
            const chunkTimes: number[] = []
            let receivedBytes = 0
            let receivingTimer: ReturnType<typeof setTimeout> | undefined
            let progressTimer: ReturnType<typeof setTimeout> | undefined

            const showProgress = () => {
                clearTimeout(progressTimer)
                progressTimer = undefined
                const stream = currentStream()
                if(stream && stream.receivedBytes !== receivedBytes) {
                    stream.receivedBytes = receivedBytes
                    stream.revision++
                }
            }

            const onResponseProgress = (progress: ResponseProgress) => {
                if(progress.type === 'end') {
                    // a body that ended keeps the loading overlay while scripts run, a shown one tells it has ended
                    clearTimeout(receivingTimer)
                    showProgress()
                    const stream = currentStream()
                    if(stream) {
                        stream.endedAt = Date.now()
                    }
                    return
                }

                if(progress.type === 'head') {
                    if(!isNewestSend()) {
                        return
                    }

                    const view = getStreamView(getResponseContentType(progress.head), context.state.settings.customResponseFormats ?? [])

                    context.state.requestResponseStreams[tabId] = {
                        sendId,
                        head: progress.head,
                        view,
                        headAt: Date.now(),
                        receivedBytes: 0,
                        chunks: markRaw([]),
                        chunkTimes: markRaw(chunkTimes),
                        revision: 0,
                        endedAt: null,
                    }

                    // Most responses end at once, an event stream such as an MCP reply too, and keep the loading overlay
                    // then show the result with no flash of the live view. The end of the body clears this timer
                    receivingTimer = setTimeout(() => {
                        if(currentStream()) {
                            context.state.requestResponseStatus[tabId] = 'receiving'
                        }
                    }, 250)
                    return
                }

                receivedBytes += progress.bytes.byteLength
                chunkEnds.push(receivedBytes)
                chunkTimes.push(Date.now() - sendStartedAt)

                const stream = currentStream()
                if(!stream) {
                    return
                }

                stream.chunks.push(progress.bytes)

                if(progressTimer === undefined) {
                    progressTimer = setTimeout(showProgress, 100)
                }
            }

            try {
                const response = await handleRequest(requestAtClick, environment, parentHeaders, parentAuthentication, setEnvironmentVariableWrapper, enabledPlugins, context.state.activeWorkspace.location ?? null, abortController.signal, context.state.flags, onResponseProgress)

                // a body that ended before the newer Send is a whole response and is kept
                if(isSendReplaced(abortController.signal) && 'bodyIncomplete' in response && response.bodyIncomplete === 'cancelled') {
                    return response
                }

                // only while the body is the bytes that arrived, since a script can replace it
                if('_id' in response && chunkEnds.length > 0 && response.buffer?.byteLength === receivedBytes) {
                    context.state.responseChunkTimes[response._id] = markRaw({ chunkEnds, chunkTimes })
                }

                // A body cut short is kept in history only for a stream, where part of it is the point. Older versions
                // read a saved response as whole, and a response tag there would read half a JSON body. Any other one is
                // shown and not saved, as before streaming, when it was not kept at all
                const keepsResponse = !('bodyIncomplete' in response) || response.bodyIncomplete === undefined
                    || ['events', 'lines'].includes(getStreamView(getResponseContentType(response)))

                if(keepsResponse) {
                    await context.dispatch('saveResponse', {
                        workspaceId: activeTab.workspaceId,
                        collectionId: tabId,
                        response
                    })
                }

                if(isNewestSend()) {
                    context.state.requestResponses[tabId] = response
                    context.state.requestResponseStatus[tabId] = 'loaded'
                }

                // the response of this send, which a newer send on the tab may keep from being the one shown
                return response
            } finally {
                tabSends.delete(abortController)
                if(tabSends.size === 0) {
                    runningSends.delete(tabId)
                }
                clearTimeout(receivingTimer)
                clearTimeout(progressTimer)
                if(currentStream()) {
                    delete context.state.requestResponseStreams[tabId]
                    // the receiving view has nothing left to show when the response could not be saved
                    if(context.state.requestResponseStatus[tabId] === 'receiving') {
                        context.state.requestResponseStatus[tabId] = 'loading'
                    }
                }
            }
        },
        async createWorkspace(context, payload) {
            const newWorkspaceId = nanoid()

            const newWorkspace = {
                _id: newWorkspaceId,
                name: payload.name,
                _type: payload._type,
                location: payload.location,
                createdAt: new Date().getTime(),
                updatedAt: new Date().getTime()
            }

            await putWorkspace(newWorkspace)

            context.state.workspaces.unshift(newWorkspace)

            if(payload.setAsActive) {
                context.commit('setActiveWorkspace', newWorkspace)
            }

            return newWorkspaceId
        },
        async updateWorkspace(context, payload: { _id: string; updatedFields: Partial<Workspace> }) {
            const workspace = context.state.workspaces.find(item => item._id === payload._id)

            if(!workspace) {
                throw new Error('Workspace not found')
            }

            const updatedAt = new Date().getTime()

            payload.updatedFields.updatedAt = updatedAt

            reportUpdateError(await updateWorkspace(payload._id, payload.updatedFields))

            Object.keys(payload.updatedFields).forEach(updatedField => {
                (workspace as any)[updatedField] = payload.updatedFields[updatedField as keyof Workspace]
            })

            context.state.workspaces.sort((a, b) => b.updatedAt - a.updatedAt)
        },
        async deleteWorkspace(context, workspaceId) {
            // first, so a call that ends meanwhile saves no response for a deleted item
            forgetGrpcCallsForWorkspace(workspaceId)
            const collectionIds = await getAllCollectionIdsForGivenWorkspace(workspaceId)
            await deleteResponsesByCollectionIds(workspaceId, collectionIds)
            await deletePluginsByCollectionIds(workspaceId, collectionIds)
            context.state.plugins.workspace = context.state.plugins.workspace.filter(plugin => collectionIds.includes(plugin.collectionId) === false)
            await deletePluginsByWorkspace(workspaceId)
            context.state.plugins.workspace = context.state.plugins.workspace.filter(plugin => plugin.workspaceId !== workspaceId)
            await deleteCollectionsByWorkspaceId(workspaceId)
            await deleteWorkspace(workspaceId)
            context.state.workspaces = context.state.workspaces.filter(item => item._id !== workspaceId)
            collectionIds.forEach(collectionId => {
                context.commit('closeTab', collectionId)
            })
            context.commit('closeWorkspaceSockets', workspaceId)
        },
        async closeWorkspace(context, workspaceId) {
            forgetGrpcCallsForWorkspace(workspaceId)
            const collectionIds = await getAllCollectionIdsForGivenWorkspace(workspaceId)
            collectionIds.forEach(collectionId => {
                context.commit('closeTab', collectionId)
            })
            context.commit('closeWorkspaceSockets', workspaceId)
            await deleteWorkspace(workspaceId)
            context.state.workspaces = context.state.workspaces.filter(item => item._id !== workspaceId)
        },
        async loadWorkspaces(context, noActiveWorkspaceCallback = null) {
            const workspaces = await getAllWorkspaces()

            if(workspaces.length > 0) {
                context.commit('setWorkspaces', workspaces)

                const activeWorkspaceId = localStorage.getItem(constants.LOCAL_STORAGE_KEY.ACTIVE_WORKSPACE_ID)
                if(activeWorkspaceId) {
                    const activeWorkspace = workspaces.find(item => item._id === activeWorkspaceId)
                    if(activeWorkspace) {
                        context.commit('setActiveWorkspace', activeWorkspace)
                    }
                } else {
                    if (noActiveWorkspaceCallback) {
                        noActiveWorkspaceCallback()
                    }
                }
            } else {
                await context.dispatch('createWorkspace', {
                    name: 'My Collection',
                    setAsActive: true
                })

                if (context.state.activeWorkspace === null) {
                    throw new Error('activeWorkspace is null')
                }

                // update pre-existing collections with a default workspaceId, so as to not break
                // collections created before the introduction of workspaces
                await modifyCollections(context.state.activeWorkspace._id)
            }
        },
        async saveCollectionItemCollapsedState(context, payload) {
            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }
            await updateCollection(context.state.activeWorkspace._id, payload._id, { collapsed: payload.collapsed })
        },
        async duplicateWorkspace(context, { sourceWorkspace, name, type, location, includeResponseHistory } : { sourceWorkspace: Workspace, name: string, type: string, location: string, includeResponseHistory: boolean }) {
            let newWorkspaceId: string | null = null

            if(type === 'file') {
                newWorkspaceId = await context.dispatch('createWorkspace', {
                    name,
                    _type: type,
                    location,
                })
            } else {
                newWorkspaceId = await context.dispatch('createWorkspace', {
                    name
                })
            }

            if(newWorkspaceId === null) {
                throw new Error('newWorkspaceId is null')
            }

            const { collection: workspaceCollectionItems, workspace } = await getCollectionForWorkspace(sourceWorkspace._id)

            workspaceCollectionItems.forEach(collectionItem => {
                collectionItem.workspaceId = newWorkspaceId as string
            })

            const collectionTree = toTree(workspaceCollectionItems)

            const oldNewIdMapping = generateNewIdsForTree(collectionTree)

            if (type === 'file') {
                // this will call ensureRestfoxCollection to create restfox workspace if it doesn't exist
                // this method will return 0 records
                await getCollectionForWorkspace(newWorkspaceId)
            }

            const result = await createCollections(newWorkspaceId, flattenTree(collectionTree))

            reportEnvironmentsErrors(result)

            if(result.error) {
                emitter.emit('error', result.error)
                return result
            }

            // duplicate workspace plugins

            const idMap = new Map<string, string>()

            result.results.forEach((collectionItemResult) => {
                if(collectionItemResult.oldCollectionId && collectionItemResult.newCollectionId) {
                    idMap.set(collectionItemResult.oldCollectionId, collectionItemResult.newCollectionId)
                }
            })

            const plugins: Plugin[] = await getWorkspacePlugins(sourceWorkspace._id)

            const newPlugins: Plugin[] = []

            plugins.forEach(plugin => {
                // a request's or folder's script that an import gave the workspace's id as well is copied once below,
                // for the new item, so the source item does not get a second copy and the new one belongs to the new workspace
                if(plugin.workspaceId && !plugin.collectionId) {
                    const newPlugin = JSON.parse(JSON.stringify(plugin))
                    newPlugin._id = nanoid()
                    newPlugin.workspaceId = newWorkspaceId
                    newPlugin.createdAt = new Date().getTime()
                    newPlugin.updatedAt = new Date().getTime()
                    newPlugins.push(newPlugin)
                }

                if(plugin.collectionId && plugin.collectionId in oldNewIdMapping) {
                    const newPlugin = JSON.parse(JSON.stringify(plugin))
                    let newCollectionId = oldNewIdMapping[plugin.collectionId]
                    if(idMap.size > 0 && idMap.has(newCollectionId)) {
                        newCollectionId = idMap.get(newCollectionId) as string
                    }
                    newPlugin._id = nanoid()
                    newPlugin.collectionId = newCollectionId
                    if(newPlugin.workspaceId) {
                        newPlugin.workspaceId = newWorkspaceId
                    }
                    newPlugin.createdAt = new Date().getTime()
                    newPlugin.updatedAt = new Date().getTime()
                    newPlugins.push(newPlugin)
                }
            })

            await createPlugins(newPlugins, newWorkspaceId)

            // duplicate workspace environments

            let updateWorkspaceObject: Partial<Workspace> | null = null

            // is not null if file workspace
            if(workspace) {
                if(workspace.environment) {
                    updateWorkspaceObject = {
                        environment: workspace.environment,
                        environments: workspace.environments,
                        currentEnvironment: workspace.currentEnvironment,
                    }
                }
            } else {
                // get workspace environment for non-file workspaces
                updateWorkspaceObject = {
                    environment: sourceWorkspace.environment,
                    environments: sourceWorkspace.environments,
                    currentEnvironment: sourceWorkspace.currentEnvironment,
                }
            }

            if(updateWorkspaceObject && Object.keys(updateWorkspaceObject).length > 0) {
                context.dispatch('updateWorkspace', {
                    _id: newWorkspaceId,
                    updatedFields: updateWorkspaceObject
                })
            }

            // duplicate response history

            if(includeResponseHistory) {
                console.log('Duplicating response history')

                const responses: RequestFinalResponse[] = []

                for(const oldCollectionId of Object.keys(oldNewIdMapping)) {
                    const responsesForCollectionId = await getResponsesByCollectionId(sourceWorkspace._id, oldCollectionId)
                    responsesForCollectionId.forEach(response => {
                        response._id = nanoid()
                        let newCollectionId = oldNewIdMapping[oldCollectionId]
                        if(idMap.size > 0 && idMap.has(newCollectionId)) {
                            newCollectionId = idMap.get(newCollectionId) as string
                        }
                        response.collectionId = newCollectionId
                    })
                    responses.push(...responsesForCollectionId)
                }

                console.log('responses', responses)

                for(const newResponse of responses) {
                    await createResponse(newWorkspaceId, newResponse)
                }
            }
        },
        async setCollectionTree(context, { collectionTree, parentId = null, plugins = [] }: { collectionTree: CollectionItem[], parentId: string | null, plugins: Plugin[] }) {
            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            const imported = collectionTree
            let siblings: CollectionItem[]
            if(parentId) {
                const parentCollection = findItemInTreeById(context.state.collectionTree, parentId)
                if(parentCollection === null) {
                    throw new Error('Parent collection not found')
                }
                if(parentCollection.children === undefined) {
                    throw new Error('Parent collection children not found')
                }
                siblings = parentCollection.children
            } else {
                siblings = context.state.collectionTree
            }
            collectionTree = siblings.concat(imported)

            // the order each item had, so only items the import moved merge a new one
            const sortOrderBefore = new Map(context.state.collection.map(item => [item._id, item.sortOrder]))
            // the imported items go after the ones there, whose own items keep their order
            appendInSortOrder(siblings, imported)
            imported.forEach(item => addSortOrderToTree(item.children ?? []))

            const flattenedCollectionTree: CollectionItem[] = JSON.parse(JSON.stringify(flattenTree(collectionTree)))
            // an item already in the workspace only takes its new sort order, merged into its file after its own writes,
            // so an open tab's save, which the renumbering itself can start, keeps its turn and its version
            const existingIds = new Set(context.state.collection.map(item => item._id))
            const result = await createCollections(context.state.activeWorkspace._id, flattenedCollectionTree.filter(item => !existingIds.has(item._id)))

            reportEnvironmentsErrors(result)

            if(result.error) {
                emitter.emit('error', result.error)
                return result
            }

            const idMap = new Map<string, string>()

            result.results.forEach((collectionItemResult) => {
                if(collectionItemResult.oldCollectionId && collectionItemResult.newCollectionId) {
                    idMap.set(collectionItemResult.oldCollectionId, collectionItemResult.newCollectionId)
                }
            })

            // A file workspace gives the items their file paths as ids, which their response tags must read too
            const pathIds = Object.fromEntries(idMap)
            for(const item of flattenedCollectionTree) {
                const pathId = idMap.get(item._id)
                if(pathId === undefined) {
                    continue
                }
                const replaced = replaceResponseTagRequestIds(item, pathIds)
                const changed = Object.entries(replaced).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(item[key as keyof CollectionItem]))
                // A folder's file merges one field at a time, and only these are written by its create
                const saves = item._type === 'request_group'
                    ? changed.filter(([key]) => ['headers', 'authentication', 'environments'].includes(key)).map(([key, value]) => ({ [key]: value }))
                    : changed.length > 0 ? [{ _type: item._type, ...Object.fromEntries(changed) }] : []
                for(const fields of saves) {
                    reportUpdateError(await updateCollection(context.state.activeWorkspace._id, pathId, fields))
                }
            }

            if (plugins.length > 0) {
                // assign new ids to the imported / duplicated plugins
                // else the original request & request folders where the
                // plugins were exported from will lose their plugins
                // also update timestamps
                plugins.forEach(plugin => {
                    plugin._id = nanoid()
                    plugin.collectionId = (plugin.collectionId ? idMap.get(plugin.collectionId) : null) ?? plugin.collectionId
                    plugin.createdAt = new Date().getTime()
                    plugin.updatedAt = new Date().getTime()
                })
                // the items are saved, so a failed script copy is reported and the import still shows them
                try {
                    await createPlugins(plugins, context.state.activeWorkspace._id)
                    context.state.plugins.workspace.push(...plugins)
                } catch(error: any) {
                    emitter.emit('error', error.message)
                }
            }

            const sortOrderResults = await Promise.all(flattenedCollectionTree.filter(item => existingIds.has(item._id) && sortOrderBefore.get(item._id) !== item.sortOrder).map(item => mergeIntoItemFile(context, item, { sortOrder: item.sortOrder })))
            sortOrderResults.forEach(reportUpdateError)

            // in a file workspace a reload, rather than a new collection alone, so an open tab and its item are one object
            // again. A workspace in the browser keeps its tabs on their objects, which a connected socket adds what it
            // receives to
            if(context.state.activeWorkspace._type === 'file') {
                await context.dispatch('refreshWorkspace')
            } else {
                const { collection } = await getCollectionForWorkspace(context.state.activeWorkspace._id)
                context.commit('setCollection', collection)
            }

            return result
        },
        async reloadTabEnvironmentResolved(context) {
            console.log('reloadTabEnvironmentResolved')

            const refresh = ++context.state.tabEnvironmentResolvedRefresh
            const tabs = [...context.state.tabs, ...context.state.detachedTabs]
            await Promise.allSettled(tabs.map(async tab => {
                try {
                    const { environment } = await resolveEnvironmentForRequest(context, tab, 'display', { noError: true, responseTagErrors: 'placeholder' })
                    if(context.state.tabEnvironmentResolvedRefresh === refresh) {
                        context.state.tabEnvironmentResolved[tab._id] = environment
                    }
                } catch(error) {
                    if(context.state.tabEnvironmentResolvedRefresh === refresh) {
                        context.state.tabEnvironmentResolved[tab._id] = {}
                        console.error(error)
                    }
                }
            }))
        },
        async refreshWorkspaceCollection(context) {
            return inReloadTurn(() => reloadWorkspaceCollection(context))
        },
        async refreshWorkspaceTabs(context) {
            console.log('refreshWorkspaceTabs')

            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            context.state.skipPersistingActiveTab = true
            loadWorkspaceTabs(context)
            // the skip is for the reloaded tab alone. A tab reloaded under a new id, as after a rename in a file
            // workspace, is never saved, so the skip would otherwise drop the user's next change
            clearSkipPersistingActiveTabAfterUpdate(context.state)

            context.commit('persistActiveWorkspaceTabs')
        },
        async refreshWorkspace(context) {
            // the tabs in the same turn as the collection, as a reload after this one takes the open tabs as its own
            return inReloadTurn(async() => {
                // the collection reload gives up when the user opened another workspace while it read, and so do the tabs
                if(await reloadWorkspaceCollection(context) === false) {
                    return false
                }
                await context.dispatch('refreshWorkspaceTabs')
                context.commit('loadWorkspacePlugins')
                return true
            })
        },
        async updateCollectionItemName(context, collectionItem) {
            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            const workspace = context.state.activeWorkspace
            const result = await holdUnloadWhile(itemWritesSettled(workspace._id, collectionItem._id).then(() => updateCollection(workspace._id, collectionItem._id, { name: collectionItem.name })))

            if(result.error) {
                emitter.emit('error', result.error)
                // the item changed outside Restfox, such as deleted from another window, which the reload shows
                if(result.changedOutside && context.state.activeWorkspace?._id === workspace._id) {
                    context.dispatch('refreshWorkspace')
                }
                return result
            }

            // only while it is still the workspace shown, as the reload reads the one shown
            if(workspace._type === 'file' && context.state.activeWorkspace?._id === workspace._id) {
                context.dispatch('refreshWorkspace')
            }

            if(collectionItem._type === 'request_group') {
                emitter.emit('request_group', 'renamed')
            }

            return result
        },
        // headers and authentication are compared only when given, as Properties, which edits the name and the folder
        // alone, would otherwise put back the ones it opened with over a change a reload brought in meanwhile
        async updateCollectionItem(context, payload) {
            const { collectionId, name, parentId, headers, authentication } = payload
            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            const collectionItem = context.state.collection.find(item => item._id === collectionId)

            if(collectionItem === undefined) {
                throw new Error('Collection item not found')
            }

            const propertiesToUpdate: Partial<CollectionItem> = {}

            if(collectionItem.name !== name) {
                propertiesToUpdate.name = name
            }

            if(collectionItem.parentId !== parentId) {
                propertiesToUpdate.parentId = parentId
            }

            if('headers' in payload && JSON.stringify(collectionItem.headers) !== JSON.stringify(headers)) {
                propertiesToUpdate.headers = headers
            }

            if('authentication' in payload && JSON.stringify(collectionItem.authentication) !== JSON.stringify(authentication)) {
                propertiesToUpdate.authentication = authentication
            }

            if(Object.keys(propertiesToUpdate).length === 0) {
                console.log('Skipping updateCollectionItem as there are no changes in properties')
                return {
                    error: null
                }
            }

            console.log('updateCollectionItem: propertiesToUpdate', propertiesToUpdate)

            if(context.state.activeWorkspace._type === 'file') {
                // we split the operations, as the file workspace does not support updating name, parentId, headers & authentication together

                const workspaceId = context.state.activeWorkspace._id
                // the wait for the item's writes and the rename and move sent after it hold leaving the page, see
                // holdUnloadWhile. The first refused, as the item or folder changed outside Restfox, such as deleted from
                // another window, is told and the reload shows it
                if('name' in propertiesToUpdate || 'parentId' in propertiesToUpdate) {
                    const refusedResult = await holdUnloadWhile((async(): Promise<UpdateCollectionResult | null> => {
                        await itemWritesSettled(workspaceId, collectionId)
                        if('name' in propertiesToUpdate) {
                            const result = await updateCollection(workspaceId, collectionId, { name })
                            if(result.error) {
                                return result
                            }
                        }
                        if('parentId' in propertiesToUpdate) {
                            const result = await updateCollection(workspaceId, collectionId, { parentId })
                            if(result.error) {
                                return result
                            }
                        }
                        return null
                    })())

                    if(refusedResult) {
                        emitter.emit('error', refusedResult.error)
                        if(refusedResult.changedOutside && context.state.activeWorkspace?._id === workspaceId) {
                            context.dispatch('refreshWorkspace')
                        }
                        return refusedResult
                    }
                }

                if('headers' in propertiesToUpdate) {
                    const result = await mergeIntoItemFile(context, collectionItem, {
                        headers
                    })

                    if(result.error) {
                        emitter.emit('error', result.error)
                        return result
                    }

                    // the file holds something else, which the reload brings
                    if(result.changedOutside) {
                        return result
                    }
                }

                if('authentication' in propertiesToUpdate) {
                    const result = await mergeIntoItemFile(context, collectionItem, {
                        authentication
                    })

                    if(result.error) {
                        emitter.emit('error', result.error)
                        return result
                    }

                    if(result.changedOutside) {
                        return result
                    }
                }
            } else {
                await updateCollection(context.state.activeWorkspace._id, collectionId, propertiesToUpdate)
            }

            if('name' in propertiesToUpdate || 'parentId' in propertiesToUpdate) {
                if(collectionItem._type === 'request_group') {
                    emitter.emit('request_group', 'renamed')
                }

                await context.dispatch('refreshWorkspace')
            } else {
                console.log('folder collectionItem headers and authentication updated')
                collectionItem.headers = headers
                collectionItem.authentication = authentication

                // keep tab properties in tabs in sync with collectionItem
                const tab = store.state.tabs.find(tab => tab._id === collectionItem._id && tab.workspaceId === collectionItem.workspaceId)
                if(tab) {
                    Object.assign(tab, collectionItem)
                }
            }

            return {
                error: null
            }
        },
        collapseFolders(context, collectionTree: CollectionItem[]) {
            collectionTree.forEach(collectionItem => {
                if(collectionItem._type === 'request_group' && !collectionItem.collapsed) {
                    collectionItem.collapsed = true
                    context.dispatch('saveCollectionItemCollapsedState', { _id: collectionItem._id, collapsed: true })
                }
                if(collectionItem.children) {
                    context.dispatch('collapseFolders', collectionItem.children)
                }
            })
        },
        loadWorkspaceTabs(context) {
            if(context.state.activeWorkspace === null) {
                throw new Error('activeWorkspace is null')
            }

            loadWorkspaceTabs(context)
        },
        async startCollectionRunner(context, { source, selectedRequests, iterations, delayMs, continueOnError }: {
            source: any,
            selectedRequests: CollectionItem[],
            iterations: number,
            delayMs: number,
            continueOnError: boolean
        }) {
            if (context.state.collectionRunner.isRunning) {
                throw new Error('A collection run is already in progress')
            }

            if (selectedRequests.length === 0) {
                throw new Error('No requests selected')
            }

            // Initialize runner state
            const results: CollectionRunnerResult[] = []
            const collectionTree = context.state.collectionTree
            for (let i = 1; i <= iterations; i++) {
                selectedRequests.forEach(req => {
                    results.push({
                        requestId: req._id,
                        requestName: req.name,
                        method: req.method,
                        parentPath: getParentPath(collectionTree, req._id),
                        iteration: i,
                        status: 'pending',
                    })
                })
            }

            context.state.collectionRunner = {
                isRunning: true,
                sourceId: source._id,
                sourceName: source.name,
                allRequests: source._type === 'collection' ? getAllHttpRequestsInFolder({ children: source.children } as any) : getAllHttpRequestsInFolder(source),
                selectedRequests,
                currentRequestIndex: 0,
                currentIteration: 1,
                totalIterations: iterations,
                delayMs,
                results,
                abortController: new AbortController(),
                continueOnError,
                startTime: Date.now(),
                currentRequestId: null
            }

            // Don't await - let it run in background so modal can show immediately
            context.dispatch('executeCollectionRunnerNext')
        },
        async executeCollectionRunnerNext(context) {
            const runner = context.state.collectionRunner
            const isCurrentRun = () => context.state.collectionRunner === runner && runner.isRunning && !runner.abortController?.signal.aborted

            if (!runner.isRunning) {
                return
            }

            // Check if current iteration complete
            if (runner.currentRequestIndex >= runner.selectedRequests.length) {
                // Check if this was the last iteration
                if (runner.currentIteration >= runner.totalIterations) {
                    context.commit('completeCollectionRunner')
                    return
                }
                context.commit('advanceCollectionRunnerProgress', {
                    requestIndex: 0,
                    iteration: runner.currentIteration + 1
                })
                await context.dispatch('executeCollectionRunnerNext')
                return
            }

            // Check if aborted
            if (runner.abortController?.signal.aborted) {
                context.commit('abortCollectionRunner')
                return
            }

            const currentRequest = runner.selectedRequests[runner.currentRequestIndex]
            const resultIndex = (runner.currentIteration - 1) * runner.selectedRequests.length + runner.currentRequestIndex

            // Set status to running and track current request
            context.commit('startCollectionRunnerRequest', {
                resultIndex,
                requestId: currentRequest._id
            })

            const startTime = Date.now()
            // the response of this send, not the one the tab shows, which another send on it can replace
            const response = await context.dispatch('sendRequest', currentRequest)
            if(!isCurrentRun()) {
                return
            }
            const timeTaken = Date.now() - startTime

            // Check for failure: either response error OR any failed tests
            // a body cut short counts as a failed request, even when its tests passed
            const hasResponseError = response && (response.error || response.bodyIncomplete)
            const hasFailedTests = response && response.testResults && response.testResults.some((test: PluginTestResult) => !test.passed)

            if (hasResponseError || hasFailedTests) {
                // Request failed - determine error message
                let errorMessage: string
                if (hasResponseError) {
                    errorMessage = response.error || BODY_INCOMPLETE_MESSAGES[response.bodyIncomplete as BodyIncomplete]
                } else {
                    const failedCount = response.testResults.filter((test: PluginTestResult) => !test.passed).length
                    errorMessage = `${failedCount} test(s) failed`
                }

                context.commit('completeCollectionRunnerRequest', {
                    resultIndex,
                    status: 'error',
                    timeTaken,
                    statusCode: response?.status,
                    url: response?.url,
                    responseSize: response?.buffer?.byteLength,
                    testResults: response?.testResults,
                    error: errorMessage
                })

                if (runner.continueOnError) {
                    // Delay before next request
                    if (runner.delayMs > 0) {
                        await new Promise<void>((resolve) => {
                            const timeout = setTimeout(resolve, runner.delayMs)
                            runner.abortController?.signal.addEventListener('abort', () => {
                                clearTimeout(timeout)
                                resolve()
                            }, { once: true })
                        })
                        if(!isCurrentRun()) {
                            return
                        }
                    }
                    context.commit('advanceCollectionRunnerProgress', {
                        requestIndex: runner.currentRequestIndex + 1,
                        iteration: runner.currentIteration
                    })
                    await context.dispatch('executeCollectionRunnerNext')
                } else {
                    context.commit('completeCollectionRunner')
                }
            } else {
                // Request succeeded
                context.commit('completeCollectionRunnerRequest', {
                    resultIndex,
                    status: 'success',
                    timeTaken,
                    statusCode: response?.status,
                    url: response?.url,
                    responseSize: response?.buffer?.byteLength,
                    testResults: response?.testResults
                })

                // Delay before next request
                if (runner.delayMs > 0) {
                    await new Promise<void>((resolve) => {
                        const timeout = setTimeout(resolve, runner.delayMs)
                        runner.abortController?.signal.addEventListener('abort', () => {
                            clearTimeout(timeout)
                            resolve()
                        }, { once: true })
                    })
                    if(!isCurrentRun()) {
                        return
                    }
                }

                context.commit('advanceCollectionRunnerProgress', {
                    requestIndex: runner.currentRequestIndex + 1,
                    iteration: runner.currentIteration
                })
                await context.dispatch('executeCollectionRunnerNext')
            }
        },
        cancelCollectionRunner(context) {
            // Abort the currently running request if any
            const currentRequestId = context.state.collectionRunner.currentRequestId
            if (currentRequestId && context.state.requestAbortController[currentRequestId]) {
                context.state.requestAbortController[currentRequestId].abort()
            }

            // Abort the runner's abort controller to stop future iterations
            if (context.state.collectionRunner.abortController) {
                context.state.collectionRunner.abortController.abort()
            }

            context.commit('abortCollectionRunner')
        },
    }
})

export default store

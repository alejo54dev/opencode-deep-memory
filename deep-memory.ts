/**
*	deep-memory.ts
*
*	OpenCode plugin — global memory via SQLite FTS5.
*	Stores conversation records, recalls relevant context on demand.
*
*	Install: cp deep-memory.ts ~/.config/opencode/plugins/deep-memory.ts
*	Storage: ~/.config/opencode/storage/deep-memory.db
*	Config:  ~/.config/opencode/deep-memory.jsonc
*	Log:     ~/.config/opencode/deep-memory.log
*
*	@example ~/.config/opencode/deep-memory.jsonc
*	{
*		"enabled": true,            // master switch
*		"data_keep_days": 600,      // 0 = forever, prune records older than this on startup
*		"log_level": "info"         // "silent" | "error" | "info" | "debug"
*	}
*
*	@name deep-memory
*	@version 1.1.42
*	@author Alejandro Carraretto
*	@assistant DeepSeek-Flash
*	@license AGPL-3.0
*	@compatibility OpenCode v2
*/

import { Plugin, type Context } from "@opencode/plugin" ;
import { Database } from "bun:sqlite" ;
import { createHash } from "node:crypto" ;
import { mkdirSync, existsSync, appendFileSync, readFileSync } from "node:fs" ;
import { homedir } from "node:os" ;
import { join } from "node:path" ;

// ─── Paths ─────────────────────────────────────────────────────────────────

const CONFIG_DIR  = join( homedir(), ".config", "opencode" ) ;
const CONFIG_FILE = join( CONFIG_DIR, "deep-memory.jsonc" ) ;
const LOG_FILE    = join( CONFIG_DIR, "deep-memory.log" ) ;
const STORAGE_DIR = join( CONFIG_DIR, "storage" ) ;
const DB_PATH     = join( STORAGE_DIR, "deep-memory.db" ) ;

// ─── Constants ─────────────────────────────────────────────────────────────

const CONFIG : Config =
{
	enabled        : true, // master switch
	data_keep_days : 600,  // 0 = forever, prune records older than this on startup
	log_level      : "info",
};

const LOG_LEVEL =
{
	SILENT : 0,
	ERROR  : 1,
	INFO   : 2,
	DEBUG  : 3,
} as const ;

// Tuning — measured constants, not knobs
const DEDUP_THRESHOLD = 0.65 ;   // trigram Jaccard above which a record is a near-duplicate
const RECENT_WINDOW   = 200 ;    // records compared on every store for near-dup detection
const DEFAULT_RESULTS = 10 ;     // recall results when the caller passes no max_results
const MAX_RESULTS     = 20 ;     // hard cap per recall call (the block budget still caps the output)
const BUDGET_WORDS    = 1200 ;   // word budget per recall block
const SNIPPET_CHARS   = 600 ;    // max chars per snippet before sentence-boundary truncation
const MAX_SESSIONS    = 32 ;     // tracked sessions before the oldest seen-set is dropped

// Messages injected by auto-handoff are session plumbing, not user content.
const HANDOFF_PREFIX = "<handoff-resume>" ;

// Optional/additional chat content filter. (empty by default)
const FILTER_PATTERNS =
[
	// Reference: https://github.com/Opencode-DCP/opencode-dynamic-context-pruning/blob/master/lib/messages/utils.ts
	/<dcp[^>]*>[\s\S]*?<\/dcp[^>]*>/gi,
	/<\/?dcp[^>]*>/gi,
	/\[Tool output truncated/gi,
	/\[Old tool result/gi,
	/▣\s*(?:DCP|Compression)[\s\S]*/gi,
	/\[Compressed[\s\S]*/gi,
	// V2 synthetic blocks — fallback when stored metadata is unavailable
	/^\s*<(conversation-checkpoint|background-result|system-update|skill_content)[^>]*>[\s\S]*?(?:<\/\1[^>]*>|$)/i
];

// Host background-job sources are runtime notices, not conversation.
const RUNTIME_SOURCES = new Set( [ "shell", "subagent", "codemode", "image", "video" ] ) ;

const SEARCH_DESC = [
	"Search global memory for past records, decisions, or facts across",
	"all projects and sessions. Use this when you need to recall past work.",
].join( " " ) ;

const SEARCH_QUERY_DESC = [
	"The search query — natural language text",
	"describing what to find in memory",
].join( " " ) ;

const SEARCH_MAX_RESULTS_DESC = [
	"Maximum number of results to return",
	"(default: 10, max: 20)",
].join( " " ) ;

const STORE_DESC = [
	"Store a fact, decision, or piece of information in global memory.",
	"Use this when the user explicitly asks to remember something that should be",
	"retrievable by memory_search in future sessions.",
].join( " " ) ;

const STORE_ROLE_DESC = [
	"Role for the stored record",
	"(determines how it appears in search results)",
].join( " " ) ;

const STORE_CONTENT_DESC = [
	"The content to store — a fact, decision, or piece of information",
].join( " " ) ;

const SYSTEM_PROMPT = [
	"<memory>",
	"memory_search() reads global memory across projects and sessions;",
	"memory_store() persists an explicit fact or decision.",
	"When you don't know something, search memory before inventing; if memory",
	"has nothing, look outside.",
	"Store only when the user explicitly asks.",
	"</memory>",
].join( "\n" ) ;

// ─── Interfaces ────────────────────────────────────────────────────────────

interface Config
{
	enabled        : boolean ;
	data_keep_days : number ;
	log_level      : "silent" | "error" | "info" | "debug" ;
}

interface MemoryHit
{
	id : string ;
	role : "user" | "assistant" ;
	content : string ;
	created : string ;
}

// A message as exposed by the v2 context hook: model-facing content parts
interface MessageLike
{
	id? : string ;
	role : string ;
	content : Array<{ type : string; text? : string }> ;
	metadata? : Record<string, unknown> ;
}

// A stored session message as returned by ctx.session.context()
interface StoredMessage
{
	type : string ;
	text? : string ;
	content? : Array<{ type : string; text? : string }> ;
}

type StoreOutcome = "stored" | "duplicate" | "similar" | "invalid" ;

// ─── Global Helpers ──────────────────────────────────────────────────────────

// Current local datetime as ISO-like string: "2026-07-06T20:30:26"
function timestamp() : string
{
	const utc    = new Date() ;
	const offset = utc.getTimezoneOffset() ;
	const local  = new Date( utc.getTime() - offset * 60 * 1000 ) ;

	return local.toISOString().slice( 0, 19 ) ;
}

// Load config from ~/.config/opencode/deep-memory.jsonc, fall back to defaults
function loadConfig() : Config
{
	let file : Partial<Config> = {} ;
	let loaded = false ;

	try
	{
		file = Bun.JSONC.parse( readFileSync( CONFIG_FILE, "utf8" ) ) as Partial<Config> ;
		loaded = true ;
	}
	catch
	{
		log( LOG_LEVEL.ERROR, `Config not found or parse error at ${ CONFIG_FILE }` ) ;
	}

	Object.assign( CONFIG, file ) ;

	CONFIG.data_keep_days = Math.max( 0, CONFIG.data_keep_days ) ;

	log( LOG_LEVEL.INFO, loaded ? "Config loaded" : "Config loaded (defaults)" ) ;

	return CONFIG ;
}

// Append timestamped entry to ~/.config/opencode/deep-memory.log
function log( level : number, message : string ) : void
{
	const min = LOG_LEVEL[ ( CONFIG.log_level ?? "info" ).toUpperCase() ] ?? LOG_LEVEL.ERROR ;

	if ( level > min ) return ;

	const label = Object.keys( LOG_LEVEL )[ level ] ?? "" ;

	try
	{
		appendFileSync( LOG_FILE, `[${ timestamp() }] [${ label }]: ${ message }\n` ) ;
	}
	catch {}
}

// Wrap a tool body so it never throws: log the error, return a block
function guardTool<A>( tag : string, open : string, fn : ( args : A ) => string ) : ( args : A ) => Promise<{ content : string }>
{
	return async ( args : A ) =>
	{
		try
		{
			return { content : fn( args ) } ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `${ tag }: ${ ( err as Error ).message }` ) ;
			return { content : `<${ open }>\n(error: ${ tag })\n</${ open }>` } ;
		}
	} ;
}

// ─── DeepMemory ────────────────────────────────────────────────────────────

class DeepMemory
{
	private config : Config ;
	private db : Database ;
	private stmtInsert : ReturnType<Database[ "prepare" ]> ;
	private stmtExists : ReturnType<Database[ "prepare" ]> ;
	private stmtSearch : ReturnType<Database[ "prepare" ]> ;
	private stmtRecent : ReturnType<Database[ "prepare" ]> ;
	private seen : Map<string, Set<string>> = new Map() ;
	private client : Context[ "session" ] ;

	constructor( config : Config, client : Context[ "session" ] )
	{
		this.config = config ;
		this.client = client ;

		if ( ! existsSync( STORAGE_DIR ) )
			mkdirSync( STORAGE_DIR, { recursive : true } ) ;

		this.db = new Database( DB_PATH ) ;

		this.db.exec(
			`PRAGMA synchronous  = NORMAL ;
			 PRAGMA temp_store   = MEMORY ;
			 PRAGMA cache_size   = -16384 ;
			 PRAGMA journal_mode = WAL ;
			 PRAGMA busy_timeout = 5000 ;`
		);

		this.db.exec(
			`CREATE TABLE IF NOT EXISTS records (
				id       TEXT PRIMARY KEY,
				role     TEXT NOT NULL CHECK( role IN ( 'user','assistant' ) ),
				content  TEXT NOT NULL,
				created  TEXT DEFAULT ( datetime( 'now' ) )
			 );
			 CREATE INDEX IF NOT EXISTS idx_records_created
				ON records( created )
			 ;
			 CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
				role UNINDEXED,
				content,
				content='records',
				tokenize="unicode61 remove_diacritics 1"
			 );
			 CREATE TRIGGER IF NOT EXISTS records_ai AFTER INSERT ON records BEGIN
				INSERT INTO records_fts( rowid, role, content ) VALUES ( NEW.rowid, NEW.role, NEW.content );
			 END
			 ;
			 CREATE TRIGGER IF NOT EXISTS records_ad AFTER DELETE ON records BEGIN
				INSERT INTO records_fts( records_fts, rowid ) VALUES( 'delete', OLD.rowid );
			 END
			 ;
			 CREATE TRIGGER IF NOT EXISTS records_au AFTER UPDATE ON records BEGIN
				INSERT INTO records_fts( records_fts, rowid ) VALUES( 'delete', OLD.rowid );
				INSERT INTO records_fts( rowid, role, content ) VALUES ( NEW.rowid, NEW.role, NEW.content );
			 END
			 ;
			 CREATE TABLE IF NOT EXISTS meta (
				key    TEXT PRIMARY KEY,
				value  TEXT NOT NULL
			 );`
		);

		// Rebuild the external-content index once per database (v1 could delete
		// a record without the matching FTS5 'delete' row). The meta marker
		// keeps later startups from paying for a full rebuild.
		const rebuilt = this.db.query( "SELECT 1 FROM meta WHERE key = 'fts_rebuilt_v2'" ).get() ;

		if ( ! rebuilt )
		{
			this.db.exec( "INSERT INTO records_fts( records_fts ) VALUES( 'rebuild' )" ) ;
			this.db.run( "INSERT OR REPLACE INTO meta ( key, value ) VALUES ( 'fts_rebuilt_v2', datetime( 'now' ) )" ) ;
			log( LOG_LEVEL.INFO, "FTS5 index rebuilt" ) ;
		}

		this.stmtInsert = this.db.prepare(
			"INSERT OR IGNORE INTO records ( id, role, content ) VALUES ( ?, ?, ? )"
		) ;

		this.stmtExists = this.db.prepare(
			"SELECT 1 FROM records WHERE id = ?"
		) ;

		this.stmtSearch = this.db.prepare(
			`SELECT t.id, t.role, t.content, t.created
			 FROM records_fts JOIN records AS t ON records_fts.rowid = t.rowid
			 WHERE records_fts MATCH ?
			 ORDER BY bm25( records_fts )
			 LIMIT ?`
		) ;

		this.stmtRecent = this.db.prepare(
			"SELECT content FROM records ORDER BY created DESC, rowid DESC LIMIT ?"
		);

		const pruned = this.prune( this.config.data_keep_days ) ;
		if ( pruned > 0 )
			log( LOG_LEVEL.INFO, `Pruned: ${pruned} records` ) ;
	}

	// ── Internal helpers ───────────────────────────────────────────────

	// MD5 hex of role + normalized content — record ID and exact-dedup key
	protected hashContent( role : string, content : string ) : string
	{
		return createHash( "md5" ).update( role + ":" + content.toLowerCase() ).digest( "hex" ) ;
	}

	// Strip DCP/system/thinking/tool tags (preserves original case)
	protected normalizeContent( text : string | undefined ) : string
	{
		if ( ! text ) return "" ;

		for ( const pattern of FILTER_PATTERNS )
			text = text.replace( pattern, "" ) ;

		return text.replace( /\s+/g, " " ).trim() ;
	}

	// True if message is a synthetic runtime notice or compaction checkpoint
	protected isRuntimeMessage( message : MessageLike ) : boolean
	{
		const meta   = message.metadata ?? {} ;
		const source = typeof meta.source == "string" ? meta.source : "" ;

		return RUNTIME_SOURCES.has( source )
			|| typeof meta.keepID == "string"
			|| meta.recent != null ;
	}

	// Extract plain text from a model-facing message, stripping runtime parts
	protected extractText( message : MessageLike ) : string
	{
		if ( message.role != "user" && message.role != "assistant" ) return "" ;

		const parts : string[] = [] ;

		for ( const part of message.content ?? [] )
		{
			if ( part.type != "text" ) continue ;
			if ( part.text ) parts.push( part.text ) ;
		}

		return parts.join( "\n" ).trim() ;
	}

	// Extract plain text from a stored session message (user text or assistant parts)
	protected extractStoredText( message : StoredMessage ) : string
	{
		if ( message.type != "user" && message.type != "assistant" ) return "" ;

		const parts : string[] = [] ;

		if ( typeof message.text == "string" ) parts.push( message.text ) ;

		for ( const part of message.content ?? [] )
		{
			if ( part.type != "text" ) continue ;
			if ( part.text ) parts.push( part.text ) ;
		}

		return parts.join( "\n" ).trim() ;
	}

	// Character 3-gram shingles of normalized text (first 800 chars)
	protected trigrams( text : string ) : Set<string>
	{
		const normalized = text.toLowerCase().replace( /\s+/g, " " ).trim().slice( 0, 800 ) ;
		const grams = new Set<string>() ;

		for ( let i = 0 ; i <= normalized.length - 3 ; i++ )
			grams.add( normalized.slice( i, i + 3 ) ) ;

		return grams ;
	}

	// Trigram-Jaccard against the recent window; true when a near-dup exists
	protected isNearDuplicate( normalized : string ) : boolean
	{
		const fresh = this.trigrams( normalized ) ;
		if ( fresh.size < 3 ) return false ;

		for ( const recent of this.stmtRecent.all( RECENT_WINDOW ) as Array<{ content : string }> )
		{
			const other = this.trigrams( recent.content ) ;
			if ( other.size < 3 ) continue ;

			let inter = 0 ;
			for ( const gram of fresh )
				if ( other.has( gram ) ) inter ++ ;

			if ( inter / ( fresh.size + other.size - inter ) > DEDUP_THRESHOLD ) return true ;
		}

		return false ;
	}

	// Convert free-form text into a safe FTS5 OR-query
	protected sanitizeQuery( input : string ) : string
	{
		if ( ! input || typeof input != "string" ) return "" ;

		const cleaned = input.toLowerCase().replace( /[^\p{L}\p{N}]+/gu, " " ) ;
		const terms = cleaned.split( /\s+/ ).filter( t => t.length > 1 ) ;

		if ( ! terms.length ) return "" ;

		return terms.map( t => `"${t}"*` ).join( " OR " ) ;
	}

	// FTS5 search ordered by bm25 relevance
	protected searchMemories( query : string, limit : number ) : MemoryHit[]
	{
		const sanitized = this.sanitizeQuery( query ) ;
		if ( ! sanitized ) return [] ;

		return this.stmtSearch.all( sanitized, limit ) as MemoryHit[] ;
	}

	// Compress ranked hits into a budgeted context block
	protected compressMemories( hits : MemoryHit[] ) : string
	{
		const parts : string[] = [] ;
		let budget = BUDGET_WORDS ;

		for ( const h of hits )
		{
			let snippet = h.content.trim() ;
			if ( snippet.length > SNIPPET_CHARS )
			{
				const truncated = snippet.slice( 0, SNIPPET_CHARS ) ;
				const match     = truncated.match( /[\s\S]*[.!?](?=\s|$)/ ) ;

				snippet = match ? match[ 0 ].trimEnd() + "…" : truncated + "…" ;
			}

			const line = h.role == "assistant"
				? `${h.created} → ${snippet}`
				: `${h.created}   ${snippet}` ;

			const est = Math.max( 1, line.split( /\s+/ ).filter( Boolean ).length ) ;
			if ( est > budget ) break ;

			parts.push( line ) ;
			budget -= est ;
		}

		return parts.join( "\n" ) ;
	}

	// Delete records older than keepDays; returns deleted count. 0 = noop
	protected prune( keepDays : number ) : number
	{
		if ( keepDays <= 0 ) return 0 ;

		const result = this.db.run(
			"DELETE FROM records WHERE created < datetime( 'now', ? )",
			[ `-${ keepDays } days` ]
		);

		return result.changes ?? 0 ;
	}

	// Fetch the last conversation message through the session context (backfill)
	protected async fetchLastMessage( sessionID : string ) : Promise<StoredMessage | null>
	{
		try
		{
			const res = await this.client.context( { sessionID } ) ;
			const stored = ( Array.isArray( res ) ? res : ( res as { data? : StoredMessage[] } )?.data ) ?? [] ;

			for ( let i = stored.length - 1 ; i >= 0 ; i-- )
			{
				const msg = stored[ i ] as StoredMessage ;

				if ( msg.type != "user" && msg.type != "assistant" ) continue ;
				if ( this.extractStoredText( msg ) ) return msg ;
			}

			return null ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `fetchLastMessage: ${( err as Error ).message}` ) ;
			return null ;
		}
	}

	// ── Public hooks ──────────────────────────────────────────────────────

	// Bounded per-session seen set: oldest session dropped when the map grows
	protected seenFor( sessionID : string ) : Set<string>
	{
		let seen = this.seen.get( sessionID ) ;

		if ( ! seen )
		{
			seen = new Set() ;
			this.seen.set( sessionID, seen ) ;

			while ( this.seen.size > MAX_SESSIONS )
			{
				const oldest = this.seen.keys().next().value ;

				if ( oldest === undefined || oldest == sessionID ) break ;
				this.seen.delete( oldest ) ;
			}
		}

		return seen ;
	}

	// Store conversation messages after stripping noise (tags, metadata, etc)
	public handleMessagesTransform( sessionID : string, output : { messages : MessageLike[] } ) : void
	{
		try
		{
			if ( ! output.messages?.length ) return ;

			const seen = this.seenFor( sessionID || "unknown" ) ;

			let stored = 0 ;
			let duplicate = 0 ;
			let similar = 0 ;
			let invalid = 0 ;

			for ( const msg of output.messages )
			{
				const id = msg.id ;

				if ( id && seen.has( id ) ) continue ;
				if ( this.isRuntimeMessage( msg ) ) continue ;

				try
				{
					const result = this.storeMessage( msg ) ;

					// Mark the id only after the store attempt, so a throw
					// leaves the message eligible for the next pass.
					if ( id ) seen.add( id ) ;

					if ( result == "stored" ) stored ++ ;
					else if ( result == "duplicate" ) duplicate ++ ;
					else if ( result == "similar" ) similar ++ ;
					else if ( result == "invalid" ) invalid ++ ;
				}
				catch ( err )
				{
					log( LOG_LEVEL.ERROR, `context hook: ${( err as Error ).message }` ) ;
					continue ;
				}
			}

			if ( stored ) log( LOG_LEVEL.INFO, `Stored: ${stored} records` ) ;
			if ( duplicate || similar || invalid ) log( LOG_LEVEL.DEBUG, `Skipped: ${duplicate} duplicate, ${similar} similar, ${invalid} invalid` ) ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `context hook: ${( err as Error ).message }` ) ;
		}
	}

	// Store one record: normalize, exact dedup, near-dup gate, insert.
	// Returns the outcome so callers can report it.
	protected storeRecord( role : string, content : string ) : StoreOutcome
	{
		if ( role != "user" && role != "assistant" ) return "invalid" ;

		const normalized = this.normalizeContent( content ) ;
		if ( ! normalized ) return "invalid" ;

		const id = this.hashContent( role, normalized ) ;

		if ( this.stmtExists.get( id ) ) return "duplicate" ;

		if ( normalized.length >= 20 && this.isNearDuplicate( normalized ) )
			return "similar" ;

		const result = this.stmtInsert.run( id, role, normalized ) ;

		if ( ! result.changes ) return "duplicate" ;

		return "stored" ;
	}

	// Store one conversation message; null when it has no text to store
	protected storeMessage( msg : MessageLike ) : StoreOutcome | null
	{
		const raw = this.extractText( msg ) ;

		if ( ! raw || raw.startsWith( HANDOFF_PREFIX ) ) return null ;

		return this.storeRecord( msg.role, raw ) ;
	}

	// Store one stored session message (idle backfill); null when it has no text
	protected storeStoredMessage( msg : StoredMessage ) : StoreOutcome | null
	{
		const raw = this.extractStoredText( msg ) ;

		if ( ! raw || raw.startsWith( HANDOFF_PREFIX ) ) return null ;

		return this.storeRecord( msg.type, raw ) ;
	}

	// Append memory-search tool reminder to system prompt
	public handleSystemTransform( output : { system : Array<{ type : string; text? : string }> } ) : void
	{
		output.system.push( { type : "text", text : SYSTEM_PROMPT } ) ;
	}

	// Store an explicit fact/decision (memory_store tool)
	public store( args : { role : string; content : string } ) : string
	{
		const result = this.storeRecord( args.role, args.content ) ;

		if ( result == "stored" )
		{
			log( LOG_LEVEL.INFO, `Stored: 1 record (role=${ args.role })` ) ;
			return "<memory-store>\n(stored)\n</memory-store>" ;
		}

		if ( result == "duplicate" )
			return "<memory-store>\n(already exists)\n</memory-store>" ;

		if ( result == "similar" )
			return "<memory-store>\n(skipped: similar record exists)\n</memory-store>" ;

		return "<memory-store>\n(error: invalid role or empty content)\n</memory-store>" ;
	}

	// Search memory, compress results into a budgeted block
	public recall( args : { query : string; max_results? : number } ) : string
	{
		const limit = Math.min( MAX_RESULTS, Math.max( 1, Math.trunc( args.max_results ?? DEFAULT_RESULTS ) ) ) ;
		const hits  = this.searchMemories( args.query, limit ) ;

		log( LOG_LEVEL.DEBUG, `Search: ${hits.length} hits (limit ${limit})` ) ;

		if ( ! hits.length )
			return "<memory-result>\n(no matches found)\n</memory-result>" ;

		return `<memory-result>\n${ this.compressMemories( hits ) }\n</memory-result>` ;
	}

	// Session finished model work: backfill its last message. Runs per session
	// through the idle hook instead of once at plugin teardown.
	public async handleIdle( sessionID : string ) : Promise<void>
	{
		if ( ! sessionID ) return ;

		try
		{
			const msg = await this.fetchLastMessage( sessionID ) ;

			if ( ! msg )
			{
				log( LOG_LEVEL.DEBUG, `Backfill ${ sessionID }: no message` ) ;
				return ;
			}

			const result = this.storeStoredMessage( msg ) ;

			log( LOG_LEVEL.DEBUG, `Backfill ${ sessionID }: ${result ?? "no text"} (role=${msg.type})` ) ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `Idle backfill: ${( err as Error ).message}` ) ;
		}
	}

	// Close the database on plugin teardown
	public dispose() : void
	{
		try
		{
			this.db.close() ;
		}
		catch {}
		log( LOG_LEVEL.INFO, "Disposed" ) ;
	}
}

// ─── Plugin ────────────────────────────────────────────────────────────────

// Plugin factory: load config, open storage, register hooks
export default Plugin.define( {
	id : "deep-memory" ,
	async setup( ctx : Context ) : Promise< () => Promise< void > >
	{
		const opts = loadConfig() ;

		if ( ! opts.enabled )
		{
			log( LOG_LEVEL.INFO, "Disabled" ) ;
			return async () => {} ;
		}

		const dm = new DeepMemory( opts, ctx.session ) ;

		log( LOG_LEVEL.INFO, "Initialized" ) ;

		const registrations : Array<{ dispose : () => Promise< void > }> = [] ;

		registrations.push( await ctx.tool.transform( ( editor ) =>
		{
			editor.add( {
				name : "memory_search" ,
				description : SEARCH_DESC ,
				input : {
					type : "object" ,
					properties : {
						query : { type : "string", description : SEARCH_QUERY_DESC } ,
						max_results : { type : "number", description : SEARCH_MAX_RESULTS_DESC } ,
					} ,
					required : [ "query" ] ,
					additionalProperties : false ,
				} ,
				execute : guardTool( "memory_search", "memory-result", ( args : { query : string; max_results? : number } ) => dm.recall( args ) ) ,
			} ) ;

			editor.add( {
				name : "memory_store" ,
				description : STORE_DESC ,
				input : {
					type : "object" ,
					properties : {
						role : { type : "string", enum : [ "user", "assistant" ], description : STORE_ROLE_DESC } ,
						content : { type : "string", description : STORE_CONTENT_DESC } ,
					} ,
					required : [ "role", "content" ] ,
					additionalProperties : false ,
				} ,
				execute : guardTool( "memory_store", "memory-store", ( args : { role : string; content : string } ) => dm.store( args ) ) ,
			} ) ;
		} ) ) ;

		registrations.push( await ctx.session.hook( "context" , ( event ) =>
		{
			dm.handleMessagesTransform( event.sessionID, event as unknown as { messages : MessageLike[] } ) ;
			dm.handleSystemTransform( event as unknown as { system : Array<{ type : string; text? : string }> } ) ;
		} ) ) ;

		registrations.push( await ctx.session.hook( "experimental.idle" , ( event ) => dm.handleIdle( event.sessionID ) ) ) ;

		return async () =>
		{
			for ( const registration of registrations )
				await registration.dispose().catch( () => {} ) ;

			dm.dispose() ;
		} ;
	}
} ) ;

// ─── END ──────────────────────────────────────────────────────────────

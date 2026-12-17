package local.personalagent.android

import org.json.JSONArray
import org.json.JSONObject

/** One remembered step: what to do, the visible text it is found by, and the kind of control. Never a position on the screen. */
data class RecipeStep(val action: String, val text: String?, val role: String?)

/**
 * A route through an app that worked once, saved so the next run can follow it in the background. Steps are found by visible
 * text and role. A step with only coordinates is rejected, and coordinates next to a text label are dropped, so a recipe
 * survives a different screen size and never carries a tap position.
 */
class Recipe(val pkg: String, val name: String, val steps: List<RecipeStep>) {
    /**
     * The steps to replay. A saved type step holds no text, so each one takes the next entry of [typed]. With too few entries
     * this returns null instead of typing an empty string, which would erase what is in the field.
     */
    fun actions(typed: List<String> = emptyList()): List<ScreenAction>? {
        val values = typed.iterator()
        return steps.map { step ->
        when (step.action) {
            "click" -> ScreenAction.Click(step.text ?: "", step.role)
            "type" -> ScreenAction.Type(step.text.takeUnless { it.isNullOrEmpty() } ?: (if (values.hasNext()) values.next() else return null), intoPasswordField = false)
            "scroll" -> ScreenAction.Scroll
            else -> ScreenAction.Back
        }
        }
    }

    fun toJson(): String = JSONObject().put("package", pkg).put("name", name).put("steps", JSONArray(steps.map { step ->
        JSONObject().put("do", step.action).also { o -> step.text?.let { o.put("text", it) }; step.role?.let { o.put("role", it) } }
    })).toString()

    companion object {
        private val roles = setOf("button", "field", "tab", "link", "item", "switch", "text")
        private val verbs = setOf("click", "type", "scroll", "back")
        private val packageName = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+$")
        private val recipeName = Regex("^[a-z0-9_-]{1,40}$")
        const val MAX_STEPS = 40

        fun parse(text: String): Recipe? = try {
            val o = JSONObject(text)
            val pkg = o.getString("package"); val name = o.getString("name")
            val raw = o.getJSONArray("steps")
            if (!packageName.matches(pkg) || !recipeName.matches(name) || raw.length() > MAX_STEPS) null
            else {
                val steps = (0 until raw.length()).map { i -> step(raw.getJSONObject(i)) ?: return null }
                Recipe(pkg, name, steps)
            }
        } catch (_: Exception) { null }

        private fun step(o: JSONObject): RecipeStep? {
            val action = o.optString("do")
            val label = if (o.has("text")) o.optString("text").take(200) else null
            val role = o.optString("role").takeIf { it.isNotEmpty() }
            if (action !in verbs || (role != null && role !in roles && role != "password")) return null
            if (action == "click" && label.isNullOrBlank()) return null
            if (action == "type" && (label == null || role == "password")) return null
            if (role == "password") return null
            return RecipeStep(action, if (action == "scroll" || action == "back") null else label, role)
        }

        fun from(pkg: String, name: String, steps: List<ScreenAction>): Recipe = Recipe(pkg, name, steps.map { step ->
            when (step) {
                is ScreenAction.Click -> RecipeStep("click", step.label, step.role)
                // The text of a typed step is whatever the owner said this time. It is not kept.
                is ScreenAction.Type -> RecipeStep("type", "", null)
                ScreenAction.Scroll -> RecipeStep("scroll", null, null)
                ScreenAction.Back -> RecipeStep("back", null, null)
            }
        })
    }
}

/** The recipes learned so far. A recipe is kept only when the whole run worked; a newer one replaces the older one. */
class RecipeBook {
    private val recipes = linkedMapOf<String, Recipe>()
    fun find(pkg: String, name: String): Recipe? = recipes["$pkg/$name"]

    fun learn(pkg: String, name: String, steps: List<ScreenAction>, outcome: LoopOutcome): Boolean {
        if (outcome !is LoopOutcome.Finished || outcome.done != steps.size || steps.isEmpty()) return false
        val recipe = Recipe.from(pkg, name, steps)
        if (Recipe.parse(recipe.toJson()) == null) return false
        recipes["$pkg/$name"] = recipe
        return true
    }
}

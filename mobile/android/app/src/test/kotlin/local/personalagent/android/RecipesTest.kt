package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RecipesTest {
    private fun json(vararg steps: String) = """{"package":"in.swiggy.android","name":"reorder","steps":[${steps.joinToString(",")}]}"""

    @Test fun `a step is stored by visible text and role`() {
        val recipe = Recipe.parse(json("""{"do":"click","text":"Search","role":"button"}""", """{"do":"type","text":"biryani","role":"field"}"""))!!
        assertEquals(listOf(RecipeStep("click", "Search", "button"), RecipeStep("type", "biryani", "field")), recipe.steps)
    }

    @Test fun `a step with only coordinates is rejected`() {
        assertNull(Recipe.parse(json("""{"do":"click","x":120,"y":480}""")))
        assertNull(Recipe.parse(json("""{"do":"click","role":"button","x":120,"y":480}""")))
    }

    @Test fun `coordinates next to a text label are dropped and never stored`() {
        val recipe = Recipe.parse(json("""{"do":"click","text":"Search","x":120,"y":480}"""))!!
        assertEquals(RecipeStep("click", "Search", null), recipe.steps.single())
        assertTrue(!recipe.toJson().contains("\"x\""))
    }

    @Test fun `a recipe turns into screen actions and a password field is refused`() {
        val recipe = Recipe.parse(json("""{"do":"click","text":"Search"}""", """{"do":"scroll"}""", """{"do":"back"}"""))!!
        assertEquals(listOf(ScreenAction.Click("Search"), ScreenAction.Scroll, ScreenAction.Back), recipe.actions())
        assertNull(Recipe.parse(json("""{"do":"type","text":"hunter2","role":"password"}""")))
    }

    @Test fun `unknown verbs, too many steps and bad packages are rejected`() {
        assertNull(Recipe.parse(json("""{"do":"swipe-everything","text":"x"}""")))
        assertNull(Recipe.parse(json(*Array(41) { """{"do":"scroll"}""" })))
        assertNull(Recipe.parse("""{"package":"no spaces allowed","name":"x","steps":[]}"""))
        assertNull(Recipe.parse("not json"))
    }

    @Test fun `the book keeps a recipe only after every step worked, and the newest one replaces the old`() {
        val book = RecipeBook()
        val steps = listOf(ScreenAction.Click("Search"), ScreenAction.Back)
        assertTrue(!book.learn("in.swiggy.android", "reorder", steps, LoopOutcome.Failed(1, "no")))
        assertTrue(!book.learn("in.swiggy.android", "reorder", steps, LoopOutcome.Declined(0, "no")))
        assertNull(book.find("in.swiggy.android", "reorder"))
        assertTrue(book.learn("in.swiggy.android", "reorder", steps, LoopOutcome.Finished(2)))
        assertEquals(2, book.find("in.swiggy.android", "reorder")!!.steps.size)
        assertTrue(book.learn("in.swiggy.android", "reorder", listOf(ScreenAction.Scroll), LoopOutcome.Finished(1)))
        assertEquals(1, book.find("in.swiggy.android", "reorder")!!.steps.size)
    }

    @Test fun `a step that types never learns the text typed`() {
        val book = RecipeBook()
        book.learn("in.swiggy.android", "search", listOf(ScreenAction.Type("my secret address", false)), LoopOutcome.Finished(1))
        assertEquals("", book.find("in.swiggy.android", "search")!!.steps.single().text)
    }

    @Test fun `replaying a typed step needs fresh text and never types an empty string`() {
        val book = RecipeBook()
        book.learn("in.swiggy.android", "search", listOf(ScreenAction.Type("my secret address", false)), LoopOutcome.Finished(1))
        val recipe = book.find("in.swiggy.android", "search")!!
        assertNull(recipe.actions())
        assertEquals(listOf(ScreenAction.Type("pizza", false)), recipe.actions(listOf("pizza")))
    }
}

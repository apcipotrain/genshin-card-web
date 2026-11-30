package com.genshincard.account;

import tools.jackson.databind.json.JsonMapper;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Structural contract for the portable, non-eval rule interpreter. No hero IDs live here. */
final class ContentRuleValidator {
    private static final int MAX_ITEMS = 500_000;
    private static final int MAX_DEPTH = 160;
    private static final Set<String> NODES = Set.of(
            "Literal", "Identifier", "ThisExpression", "ArrayExpression", "ObjectExpression", "Property", "SpreadElement",
            "MemberExpression", "ChainExpression", "CallExpression", "NewExpression", "FunctionExpression", "ArrowFunctionExpression",
            "AssignmentExpression", "UpdateExpression", "UnaryExpression", "BinaryExpression", "LogicalExpression", "ConditionalExpression",
            "TemplateLiteral", "TemplateElement", "AwaitExpression", "SequenceExpression", "BlockStatement", "ExpressionStatement",
            "EmptyStatement", "VariableDeclaration", "VariableDeclarator", "ReturnStatement", "IfStatement", "ForStatement", "ForOfStatement",
            "ForInStatement", "WhileStatement", "DoWhileStatement", "SwitchStatement", "SwitchCase", "BreakStatement", "ContinueStatement",
            "ThrowStatement", "TryStatement", "CatchClause", "FunctionDeclaration", "ClassDeclaration", "ClassExpression", "ClassBody",
            "MethodDefinition", "PropertyDefinition", "ArrayPattern", "ObjectPattern", "AssignmentPattern", "RestElement");
    private static final Set<String> OPERATORS = Set.of("=", "+=", "-=", "*=", "/=", "%=", "**=", "&&=", "||=", "??=", "&=", "|=", "^=", "<<=", ">>=", ">>>=",
            "++", "--", "!", "~", "+", "-", "typeof", "void", "delete", "*", "/", "%", "**", "==", "!=", "===", "!==", "<", "<=", ">", ">=",
            "&", "|", "^", "<<", ">>", ">>>", "in", "instanceof", "&&", "||", "??");
    private static final Set<String> BLOCKED_PROPERTIES = Set.of("constructor", "prototype", "__proto__", "caller", "callee", "arguments",
            "getPrototypeOf", "setPrototypeOf", "getOwnPropertyDescriptor", "getOwnPropertyDescriptors", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__");
    private static final Set<String> BLOCKED_GLOBALS = Set.of("eval", "Function", "AsyncFunction", "GeneratorFunction", "globalThis", "window", "document", "process", "require");
    private static final Map<String, Set<String>> REQUIRED_METHODS = Map.of(
            "SkillManager", Set.of("getSkills", "executeActiveSkill"),
            "GameFlowController", Set.of("startGame"),
            "CardEffectManager", Set.of("handleActivePlay"),
            "DamageSystem", Set.of("applyHpChange"),
            "EquipEffectManager", Set.of("handleEquipPlay"),
            "AIDriver", Set.of("promptPlayCard"));
    private static final Set<String> REQUIRED_FUNCTIONS = Set.of("createPlayer", "getHandLimit", "getWeaponRange", "hasHandCards", "getRoleChineseName", "areRescueTeammates",
            "clonePlayerState", "getDistance", "isInRange", "getAlivePlayers", "findNextAlivePlayer", "isResponseCardConversion", "getResponseCards",
            "getResponseConversionLabel", "getPlayPhaseHint", "canPlayCardInUI", "getManualSkillCardSelection", "getEquipmentSkillPlayChoice", "getMetaphorCardNames",
            "getSharedHandPartner", "useSharedHandCard", "getEquipmentSkillActions", "getVentiFreeChoices", "getCompositeSkillSelection", "getDefaultCompositeSelection");

    static void validate(ContentCatalog.Rules rules, JsonMapper json) {
        if (rules == null || !"skill-ir-v1".equals(rules.format()) || !"SkillManager".equals(rules.entry())
                || rules.program() == null || !"gc-rule-ir-v1".equals(rules.program().get("format"))) invalid("规则程序格式或入口无效");
        if (!(rules.program().get("body") instanceof List<?> body) || body.isEmpty()) invalid("规则程序不能为空");
        if (json.writeValueAsString(rules).length() > 16_777_216) invalid("规则程序不能超过16MB");
        visit(rules.program(), 0, new int[]{0});
        Object prefixes = rules.program().get("aliasPrefixes");
        if (!(prefixes instanceof List<?>) || ((List<?>) prefixes).size() > 20) invalid("规则别名前缀无效");
        for (Object prefix : (List<?>) prefixes) if (!(prefix instanceof String text) || !text.matches("[a-zA-Z][a-zA-Z0-9_.-]{0,79}")) invalid("规则别名前缀无效");
        Map<String, Set<String>> definitions = new HashMap<>();
        Set<String> functions = new java.util.HashSet<>();
        for (Object raw : (List<?>) rules.program().get("body")) if (raw instanceof Map<?, ?> function && "FunctionDeclaration".equals(function.get("type"))) functions.add(nodeName(function.get("id")));
        if (!functions.containsAll(REQUIRED_FUNCTIONS)) invalid("规则程序缺少公共玩家、距离或交互函数");
        for (Object raw : (List<?>) rules.program().get("body")) {
            if (!(raw instanceof Map<?, ?> node) || !"ClassDeclaration".equals(node.get("type"))) continue;
            String name = nodeName(node.get("id"));
            if (!(node.get("body") instanceof Map<?, ?> classBody) || !(classBody.get("body") instanceof List<?> members)) invalid("规则类缺少方法");
            var methods = new java.util.HashSet<String>();
            for (Object member : (List<?>) ((Map<?, ?>) node.get("body")).get("body")) {
                if (member instanceof Map<?, ?> method && "MethodDefinition".equals(method.get("type"))) methods.add(nodeName(method.get("key")));
            }
            if (definitions.put(name, methods) != null) invalid("规则类名重复");
        }
        REQUIRED_METHODS.forEach((name, methods) -> {
            if (!definitions.containsKey(name) || !definitions.get(name).containsAll(methods)) invalid("规则程序缺少公共入口：" + name);
        });
    }

    private static void visit(Object value, int depth, int[] count) {
        if (++count[0] > MAX_ITEMS || depth > MAX_DEPTH) invalid("规则程序过大或嵌套过深");
        if (value instanceof String text) { if (text.length() > 262_144) invalid("规则文本过长"); return; }
        if (value instanceof Number number) { if (!Double.isFinite(number.doubleValue())) invalid("规则数字必须有限"); return; }
        if (value == null || value instanceof Boolean) return;
        if (value instanceof List<?> list) { list.forEach(item -> visit(item, depth + 1, count)); return; }
        if (!(value instanceof Map<?, ?> node)) invalid("规则节点包含非JSON值");
        Map<?, ?> node = (Map<?, ?>) value;
        Object type = node.get("type");
        if (type != null && (!(type instanceof String) || !NODES.contains(type))) invalid("不支持的规则节点：" + type);
        Object operator = node.get("operator");
        if ("Identifier".equals(type) && BLOCKED_GLOBALS.contains(node.get("name"))) invalid("规则引用了禁止的全局对象");
        if (operator != null && !OPERATORS.contains(operator)) invalid("不支持的规则操作符");
        if ("MemberExpression".equals(type)) {
            String property = nodeName(node.get("property"));
            if (BLOCKED_PROPERTIES.contains(property)) invalid("规则不允许访问反射或原型属性");
        }
        if ("Property".equals(type) || "PropertyDefinition".equals(type)) {
            String key = nodeName(node.get("key"));
            if (BLOCKED_PROPERTIES.contains(key)) invalid("规则不允许定义反射或原型属性");
        }
        if (node.get("generator") == Boolean.TRUE) invalid("规则不支持生成器函数");
        if (type != null && Set.of("FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression").contains(type)
                && (!(node.get("params") instanceof List<?>) || !(node.get("body") instanceof Map<?, ?>))) invalid("规则函数缺少参数或函数体");
        if ("MethodDefinition".equals(type) && (!(node.get("value") instanceof Map<?, ?> method) || !"FunctionExpression".equals(method.get("type"))
                || !Set.of("constructor", "method", "get", "set").contains(node.get("kind")))) invalid("规则方法格式无效");
        node.forEach((key, item) -> {
            if (!(key instanceof String)) invalid("规则对象字段名必须为字符串");
            visit(item, depth + 1, count);
        });
    }

    private static String nodeName(Object value) {
        if (!(value instanceof Map<?, ?> node)) return "";
        if ("Identifier".equals(node.get("type"))) return String.valueOf(node.get("name"));
        if ("Literal".equals(node.get("type"))) return String.valueOf(node.get("value"));
        return "";
    }

    private static void invalid(String reason) { throw new ApiException(400, reason); }
}

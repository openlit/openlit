package wire

import (
	"encoding/base64"
	"net/url"
	"strings"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

const bedrock = "aws.bedrock"

// bedrockRoute recognises /model/<id>/<action>. The id can hold slashes, encoded.
func bedrockRoute(address *url.URL) starter {
	path := address.EscapedPath()
	index := strings.LastIndex(path, "/model/")
	if index < 0 {
		return nil
	}
	parent, action := cut(path[index+len("/model/"):])
	model := unescaped(parent)
	start := map[string]func(*exchange, string){
		"converse": bedrockConverse, "converse-stream": bedrockConverse,
		"invoke": bedrockInvoke, "invoke-with-response-stream": bedrockInvoke,
	}[action]
	if start == nil {
		return nil
	}
	return func(call *exchange) {
		call.provider = bedrock
		call.stream = strings.HasSuffix(action, "-stream")
		start(call, model)
	}
}

func decodeBase64(encoded string) object {
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return object{}
	}
	value, _ := genai.Decode(data)
	fields, _ := value.(object)
	return fields
}
